import { describe, it, expect, beforeAll, beforeEach, afterAll } from "bun:test";
import { Agent, define, v } from "../index";
import { flushTelemetry } from "../lib/telemetry";
import { formatConfig } from "../server/config";
import { at, fakeProvider, openaiText, openaiTool, type Fake } from "./fixtures/fake-provider";

/**
 * F04 — OTLP export: one trace per run, with step, model and tool children.
 * A local collector records the payloads; no provider content is exported.
 */

let collector: any;
let endpoint = "";
let received: any[] = [];
const fakes: Fake[] = [];

beforeAll(() => {
    collector = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        fetch: async (req) => {
            received.push(await req.json());
            return Response.json({ partialSuccess: {} });
        },
    });
    endpoint = `http://127.0.0.1:${collector.port}/v1/traces`;
});

afterAll(() => {
    for (const fake of fakes) fake.stop();
    try { collector?.stop(true); } catch { /* already stopped */ }
});

beforeEach(async () => {
    await flushTelemetry();
    received = [];
});

function configure(telemetry: any) {
    formatConfig({ server: { port: 4000, telemetry }, tenants: [] } as any);
}

function makeAgent(provider: Fake, overrides: Record<string, any> = {}) {
    return new Agent({
        id: "tele",
        description: "A traced agent.",
        instructions: "You are a test agent.",
        provider: { model: "test-model", apiKey: "test-key", baseUrl: provider.url, options: { retries: 0 } },
        tools: {
            echo: define.Tool({
                id: "echo",
                description: "Echoes the text",
                inputSchema: v.object({ text: v.string().required() }),
                execute: async ({ text }) => ({ text }),
            }),
        },
        ...overrides,
    } as any);
}

const spansOf = (payloads: any[]) => payloads.flatMap((payload) =>
    (payload?.resourceSpans ?? []).flatMap((resource: any) =>
        (resource?.scopeSpans ?? []).flatMap((scope: any) => scope?.spans ?? [])));

const attribute = (span: any, key: string) => span?.attributes?.find((entry: any) => entry.key === key);

describe("telemetry — OTLP export", () => {
    it("exports the run, its steps, the model calls and the tool call", async () => {
        configure({ endpoint, serviceName: "test-service" });
        const provider = fakeProvider((_body, _req, hits) =>
            hits === 1 ? openaiTool("echo", { text: "hi" }) : openaiText("done"));
        fakes.push(provider);

        const result = await makeAgent(provider).generate("go");
        expect(result.text).toBe("done");
        await flushTelemetry();

        expect(received.length).toBeGreaterThan(0);
        const spans = spansOf(received);
        const names = spans.map((span: any) => span.name);
        expect(names).toContain("agent.run tele");
        expect(names).toContain("model.call");
        expect(names).toContain("tool.echo");

        const run = spans.find((span: any) => span.name === "agent.run tele");
        const steps = spans.filter((span: any) => span.name.startsWith("agent.step"));
        const tool = spans.find((span: any) => span.name === "tool.echo");
        expect(steps.length).toBe(2);
        expect(tool.parentSpanId).toBe(steps[0].spanId);
        expect(steps[0].parentSpanId).toBe(run.spanId);

        expect(attribute(run, "agent.id").value.stringValue).toBe("tele");
        expect(attribute(run, "gen_ai.usage.total_tokens")).toBeDefined();
        expect(attribute(run, "agent.finish_reason").value.stringValue).toBe("stop");

        // Resource attributes identify the service
        const resource = at(received, 0).resourceSpans[0].resource;
        expect(attribute({ attributes: resource.attributes }, "service.name").value.stringValue).toBe("test-service");
    });

    it("keeps thread and resource out unless `identifiers` is set", async () => {
        configure({ endpoint });
        const provider = fakeProvider(() => openaiText("ok"));
        fakes.push(provider);
        await makeAgent(provider).generate("hi", { thread: "chat-1", resource: "user-42" });
        await flushTelemetry();

        const run = spansOf(received).find((span: any) => span.name === "agent.run tele");
        expect(attribute(run, "agent.thread")).toBeUndefined();
        expect(attribute(run, "agent.resource")).toBeUndefined();

        received = [];
        configure({ endpoint, identifiers: true });
        const second = fakeProvider(() => openaiText("ok"));
        fakes.push(second);
        await makeAgent(second).generate("hi", { thread: "chat-1", resource: "user-42" });
        await flushTelemetry();

        const identified = spansOf(received).find((span: any) => span.name === "agent.run tele");
        expect(attribute(identified, "agent.thread").value.stringValue).toBe("chat-1");
        expect(attribute(identified, "agent.resource").value.stringValue).toBe("user-42");
    });

    it("exports nothing when no endpoint is configured", async () => {
        configure(undefined);
        const provider = fakeProvider(() => openaiText("ok"));
        fakes.push(provider);
        await makeAgent(provider).generate("hi");
        await flushTelemetry();
        expect(received).toEqual([]);
    });
});
