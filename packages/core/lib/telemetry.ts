import { randomBytes } from "node:crypto";
import { cfg } from "../server/config";
import { logger } from "../utils/logger";
import pkg from "../package.json";
import type { AgentTraceEvent } from "../types/agent";

/**
 * **OTLP export** — the agent runtime's traces, sent as OpenTelemetry spans.
 *
 * Off unless `server.telemetry.endpoint` is set. The exporter turns the events the
 * runtime already emits (`onTrace`) into one span per run, step, model call and tool
 * call, batches them, and POSTs OTLP/HTTP JSON. It never fails a run: an unreachable
 * collector is logged once and the batch is dropped.
 *
 * No prompt or tool **content** is exported — only identifiers, durations, tokens,
 * cost and outcome. `server.telemetry.identifiers` adds the thread / resource ids.
 */

type SpanStatus = { code: 1 | 2; message?: string };

type Span = {
    traceId: string;
    spanId: string;
    parentSpanId?: string;
    name: string;
    startAt: number;
    endAt: number;
    attributes: Record<string, string | number | boolean | undefined>;
    status?: SpanStatus;
};

const SCOPE_NAME = "anteros.agent";
const MAX_BATCH = 256;

const queue: Span[] = [];
let timer: ReturnType<typeof setInterval> | null = null;
let flushing: Promise<void> | null = null;
let warned = false;

function endpoint(): string | undefined {
    return cfg.server.telemetry?.endpoint?.trim() || undefined;
}

function hex(bytes: number): string {
    return randomBytes(bytes).toString("hex");
}

function nano(at: number): string {
    return String(Math.round(at * 1_000_000));
}

function otlpAttribute(key: string, value: string | number | boolean | undefined): any {
    if (value === undefined || value === null) return null;
    if (typeof value === "number") {
        return Number.isInteger(value)
            ? { key, value: { intValue: String(value) } }
            : { key, value: { doubleValue: value } };
    }
    if (typeof value === "boolean") return { key, value: { boolValue: value } };
    return { key, value: { stringValue: String(value) } };
}

function toOtlp(span: Span): any {
    return {
        traceId: span.traceId,
        spanId: span.spanId,
        ...(span.parentSpanId ? { parentSpanId: span.parentSpanId } : {}),
        name: span.name,
        kind: 1, // INTERNAL
        startTimeUnixNano: nano(span.startAt),
        endTimeUnixNano: nano(span.endAt),
        attributes: Object.entries(span.attributes)
            .map(([key, value]) => otlpAttribute(key, value))
            .filter(Boolean),
        ...(span.status ? { status: span.status } : {}),
    };
}

async function send(spans: Span[]): Promise<void> {
    const url = endpoint();
    if (!url || !spans.length) return;

    const body = {
        resourceSpans: [{
            resource: {
                attributes: [
                    { key: "service.name", value: { stringValue: cfg.server.telemetry?.serviceName ?? cfg.server.name ?? "anteros" } },
                    { key: "service.version", value: { stringValue: pkg.version } },
                    { key: "telemetry.sdk.name", value: { stringValue: "anteros" } },
                    { key: "telemetry.sdk.language", value: { stringValue: "typescript" } },
                ],
            },
            scopeSpans: [{
                scope: { name: SCOPE_NAME, version: pkg.version },
                spans: spans.map(toOtlp),
            }],
        }],
    };

    try {
        const response = await fetch(url, {
            method: "POST",
            headers: { "Content-Type": "application/json", ...(cfg.server.telemetry?.headers ?? {}) },
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(5_000),
        });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        warned = false;
    } catch (err: any) {
        if (!warned) {
            warned = true;
            logger.file("warn", "telemetry: OTLP export failed — spans are dropped", { error: err?.message ?? String(err) });
        }
    }
}

/** Send what is queued (the shutdown path and tests call this). */
async function flushTelemetry(): Promise<void> {
    if (flushing) await flushing;
    if (!queue.length) return;
    const batch = queue.splice(0, queue.length);
    flushing = send(batch).finally(() => { flushing = null; });
    await flushing;
}

function schedule(): void {
    if (timer) return;
    timer = setInterval(() => void flushTelemetry(), 5_000);
    if (typeof (timer as any).unref === "function") (timer as any).unref();
}

function enqueue(span: Span): void {
    queue.push(span);
    schedule();
    if (queue.length >= MAX_BATCH) void flushTelemetry();
}

type RunContext = {
    agentId?: string;
    runId?: string;
    thread?: string;
    resource?: string;
    tenant?: string;
};

/**
 * The per-run exporter — one trace (32 hex) holding the run span, its steps, and
 * their model / tool children. Returns `undefined` when telemetry is off, so the
 * runtime pays nothing for a feature it does not use.
 */
function startRunTelemetry(context: RunContext): ((event: AgentTraceEvent) => void) | undefined {
    if (!endpoint()) return undefined;

    const traceId = hex(16);
    const runSpanId = hex(8);
    const identify = cfg.server.telemetry?.identifiers === true;

    let startedAt = 0;
    let closed = false;
    const steps = new Map<number, { id: string; start: number }>();
    const tools = new Map<string, { id: string; start: number; name: string }>();

    const closeStep = (step: number, at: number) => {
        const open = steps.get(step);
        if (!open) return;
        steps.delete(step);
        enqueue({
            traceId,
            spanId: open.id,
            parentSpanId: runSpanId,
            name: `agent.step ${step}`,
            startAt: open.start,
            endAt: at,
            attributes: { "agent.step": step, "agent.id": context.agentId },
            status: { code: 1 },
        });
    };

    return (event: AgentTraceEvent) => {
        if (closed) return;

        switch (event.type) {
            case "run.start":
                startedAt = event.at;
                return;

            case "step.start": {
                // A new step closes the previous one (there is no step.end event)
                const previous = Math.max(...steps.keys(), -1);
                if (previous >= 0 && previous !== event.step) closeStep(previous, event.at);
                steps.set(event.step, { id: hex(8), start: event.at });
                return;
            }

            case "model.end": {
                enqueue({
                    traceId,
                    spanId: hex(8),
                    parentSpanId: steps.get(event.step)?.id ?? runSpanId,
                    name: "model.call",
                    startAt: Math.max(0, event.at - Math.max(0, event.durationMs)),
                    endAt: event.at,
                    attributes: {
                        "gen_ai.request.model": event.model,
                        "gen_ai.usage.input_tokens": event.usage?.inputTokens,
                        "gen_ai.usage.output_tokens": event.usage?.outputTokens,
                        "gen_ai.response.finish_reason": event.finishReason,
                        "agent.step": event.step,
                    },
                    status: { code: 1 },
                });
                return;
            }

            case "tool.start":
                tools.set(event.toolCallId, { id: hex(8), start: event.at, name: event.tool });
                return;

            case "tool.end": {
                const started = tools.get(event.toolCallId);
                tools.delete(event.toolCallId);
                enqueue({
                    traceId,
                    spanId: started?.id ?? hex(8),
                    parentSpanId: steps.get(event.step)?.id ?? runSpanId,
                    name: `tool.${event.tool}`,
                    startAt: started?.start ?? Math.max(0, event.at - Math.max(0, event.durationMs)),
                    endAt: event.at,
                    attributes: {
                        "gen_ai.tool.name": event.tool,
                        "gen_ai.tool.call_id": event.toolCallId,
                        "agent.step": event.step,
                        "agent.tool.error_code": event.errorCode,
                    },
                    status: event.errorCode ? { code: 2, message: event.errorCode } : { code: 1 },
                });
                return;
            }

            case "run.end": {
                for (const step of [...steps.keys()]) closeStep(step, event.at);
                for (const [, pending] of tools) {
                    enqueue({
                        traceId,
                        spanId: pending.id,
                        parentSpanId: runSpanId,
                        name: `tool.${pending.name}`,
                        startAt: pending.start,
                        endAt: event.at,
                        attributes: { "gen_ai.tool.name": pending.name },
                        status: { code: 2, message: "ABANDONED" },
                    });
                }
                tools.clear();
                closed = true;
                enqueue({
                    traceId,
                    spanId: runSpanId,
                    name: context.agentId ? `agent.run ${context.agentId}` : "agent.run",
                    startAt: startedAt || event.at,
                    endAt: event.at,
                    attributes: {
                        "agent.id": context.agentId,
                        "agent.tenant": context.tenant,
                        "agent.run_id": context.runId,
                        "agent.thread": identify ? context.thread : undefined,
                        "agent.resource": identify ? context.resource : undefined,
                        "gen_ai.usage.input_tokens": event.usage?.inputTokens,
                        "gen_ai.usage.output_tokens": event.usage?.outputTokens,
                        "gen_ai.usage.total_tokens": event.usage?.totalTokens,
                        "agent.cost_usd": event.usage?.cost,
                        "agent.finish_reason": event.finishReason,
                        "agent.duration_ms": event.durationMs,
                        "agent.tool_calls": event.toolStats?.calls,
                        "agent.tool_errors": event.toolStats?.errors,
                    },
                    status: event.error ? { code: 2, message: event.error } : { code: 1 },
                });
                void flushTelemetry();
                return;
            }
        }
    };
}

export { flushTelemetry, startRunTelemetry };
