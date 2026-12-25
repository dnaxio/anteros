import { AppError } from "./error";
import { logger } from "../utils/logger";
import { strictSchema } from "./jsonSchema";
import type {
    AgentArtifact,
    AgentCapabilities,
    AgentCitation,
    AgentProtocol,
    AgentMediaPart,
    AgentMessage,
    AgentProvider,
    AgentThinking,
    AgentThinkingBlock,
    AgentToolChoice,
    AgentUsage,
} from "../types/agent";

/**
 * Model provider adapters.
 *
 * Two wire protocols cover the whole field:
 *
 * - `openai`    — `POST {baseUrl}/chat/completions`, `Authorization: Bearer …`.
 *                 Every OpenAI-compatible gateway (Groq, Mistral, OpenRouter,
 *                 Ollama, LM Studio, vLLM…) speaks it too, only `baseUrl` changes.
 * - `anthropic` — `POST {baseUrl}/v1/messages`, `x-api-key: …`.
 *
 * Both are called with `fetch` — no SDK, no transitive dependency, and the
 * streaming path is plain SSE in both cases. The agent runtime only ever sees
 * the normalized shapes below.
 */

/** A tool advertised to the model (already a JSON Schema). */
export type AgentToolSpec = {
    name: string;
    description?: string;
    parameters: any;
};

export type ModelChatRequest = {
    /** System prompt (kept separate from `messages` — Anthropic wants it out of band). */
    system?: string;
    messages: AgentMessage[];
    tools?: AgentToolSpec[];
    /** How the model may use the tools (default: it chooses). */
    toolChoice?: AgentToolChoice;
    /** Extended thinking — mapped to a budget (Anthropic) or an effort (OpenAI). */
    thinking?: AgentThinking;
    /** Per-request override of the adapter's `options.temperature`. */
    temperature?: number;
    /** Per-request override of the adapter's `options.maxTokens`. */
    maxTokens?: number;
    signal?: AbortSignal;
    /** Ask for a JSON object (OpenAI-compatible providers: `response_format`). */
    json?: boolean;
    /** Ask the provider for strict schemas (OpenAI structured outputs). */
    strict?: boolean;
    /**
     * Ask for a JSON object **matching this schema** — what the provider can really
     * enforce: `response_format.json_schema` on OpenAI-compatible gateways, a forced
     * tool on Anthropic (which has no such field). Takes precedence over `json`.
     */
    jsonSchema?: { name: string; description?: string; schema: any };
    /**
     * Identity of the conversation for a stateful protocol (`openai-responses` with
     * `options.store`): the adapter keeps `previous_response_id` under this key.
     */
    stateKey?: string;
    /** The persisted Responses state, when the agent has a memory store. */
    responsesState?: { responseId: string; sentCount: number };
};

export type ModelChatResponse = {
    text: string;
    toolCalls: Array<{ id: string; name: string; argsText: string }>;
    finishReason: string;
    usage: AgentUsage;
    /** The model's reasoning, when extended thinking is on. */
    reasoning?: string;
    /** The raw reasoning blocks — Anthropic needs them echoed back with a tool round. */
    thinking?: AgentThinkingBlock[];
    /** Hosted-tool items, kept raw (replayed when the provider does not store them). */
    providerItems?: any[];
    /** Sources cited by a hosted tool (`web_search`, `file_search`). */
    citations?: AgentCitation[];
    /** Logs / files produced by hosted code execution. */
    artifacts?: AgentArtifact[];
    /** Hosted-tool calls made by this turn. */
    hosted?: { webSearch?: number; fileSearch?: number; codeExecution?: number };
    /** The Responses state to persist for the next turn (`store: true`). */
    responseState?: { responseId: string; sentCount: number };
    raw?: any;
};

export type ModelStreamEvent =
    | { type: "text"; text: string }
    /** Thinking output — the consumer decides whether to show it. */
    | { type: "reasoning"; text: string }
    /**
     * The finished reasoning blocks, signatures included — emitted at the end of a
     * turn. Anthropic requires them to be echoed back verbatim on a tool round.
     */
    | { type: "thinking_blocks"; blocks: AgentThinkingBlock[] }
    | { type: "tool_call"; index: number; id?: string; name?: string; argsText?: string }
    | { type: "citation"; citation: AgentCitation }
    | { type: "artifact"; artifact: AgentArtifact }
    | { type: "provider_items"; items: any[] }
    | { type: "hosted"; hosted: { webSearch?: number; fileSearch?: number; codeExecution?: number } }
    | { type: "response_state"; state: { responseId: string; sentCount: number } }
    | { type: "usage"; usage: Partial<AgentUsage> }
    | { type: "finish"; finishReason: string };

export type ModelAdapter = {
    /** The wire protocol this adapter speaks. */
    protocol: AgentProtocol;
    model: string;
    chat(req: ModelChatRequest): Promise<ModelChatResponse>;
    chatStream(req: ModelChatRequest): AsyncGenerator<ModelStreamEvent, void, unknown>;
};

const DEFAULT_BASE_URL: Record<AgentProtocol, string> = {
    openai: "https://api.openai.com/v1",
    "openai-responses": "https://api.openai.com/v1",
    anthropic: "https://api.anthropic.com",
};

const ENV_API_KEY: Record<AgentProtocol, string[]> = {
    openai: ["ANTEROS_AI_API_KEY", "OPENAI_API_KEY"],
    "openai-responses": ["ANTEROS_AI_API_KEY", "OPENAI_API_KEY"],
    anthropic: ["ANTEROS_AI_API_KEY", "ANTHROPIC_API_KEY"],
};

const DEFAULT_MAX_TOKENS = 4096;
const DEFAULT_TIMEOUT = 120_000;
const DEFAULT_RETRIES = 2;

const EMPTY_USAGE: AgentUsage = { inputTokens: 0, outputTokens: 0, totalTokens: 0, requests: 0 };

// ─── Configuration resolution ────────────────────────────────────────────

/**
 * The wire protocol to speak. `protocol` is canonical; `compatible` is the
 * deprecated alias kept for definitions written before the rename — `protocol`
 * wins when both are set, so an override never silently loses to the old field.
 */
function resolveProtocol(provider: AgentProvider): AgentProtocol {
    const protocol = provider.protocol ?? provider.compatible ?? "openai";
    if (protocol !== "openai" && protocol !== "openai-responses" && protocol !== "anthropic") {
        throw new AppError(`Unknown provider 'protocol': '${protocol}' — expected 'openai', 'openai-responses' or 'anthropic'`, {
            status: 500,
            code: "AGENT_PROVIDER_INVALID",
        });
    }
    return protocol;
}

/** @deprecated Renamed to `resolveProtocol`. */
const resolveCompatible = resolveProtocol;

function resolveApiKey(provider: AgentProvider, protocol: AgentProtocol): string {
    if (provider.apiKey) return provider.apiKey;
    for (const name of ENV_API_KEY[protocol]) {
        const value = Bun.env?.[name] ?? process.env?.[name];
        if (value) return value;
    }
    throw new AppError(
        `No API key for provider '${provider.model}' (protocol: ${protocol}) — pass \`provider.apiKey\` or set ${ENV_API_KEY[protocol].join(" / ")}`,
        { status: 500, code: "AGENT_PROVIDER_NO_API_KEY" },
    );
}

/**
 * API root. A bare host gets the conventional prefix appended
 * (`http://localhost:11434` → `http://localhost:11434/v1` for OpenAI-compatible
 * servers), an explicit path is used verbatim.
 */
function resolveBaseUrl(provider: AgentProvider, protocol: AgentProtocol): string {
    const raw = provider.baseUrl ?? DEFAULT_BASE_URL[protocol];
    const trimmed = raw.replace(/\/+$/, "");
    if (protocol !== "openai") return trimmed;
    try {
        const url = new URL(trimmed);
        if (url.pathname === "" || url.pathname === "/") url.pathname = "/v1";
        return url.toString().replace(/\/+$/, "");
    } catch {
        return trimmed;
    }
}

// ─── Message conversion ──────────────────────────────────────────────────

/** A part the adapters must never see — `normalizeMessages` hoists tool parts away. */
function unsupportedPart(part: unknown): AppError {
    return new AppError(
        `Unsupported content part '${(part as any)?.type}' — a \`tool-call\` / \`tool-result\` part belongs to the message, not its content`,
        { status: 500, code: "AGENT_CONTENT_INVALID" },
    );
}

function openaiContent(content: string | AgentMediaPart[]): any {
    if (typeof content === "string") return content;
    return content.map((part) => {
        switch (part.type) {
            case "text":
                return { type: "text", text: part.text };
            case "image":
                // A URL is handed to the endpoint (it fetches the image itself);
                // base64 becomes the `data:` URL OpenAI expects
                return {
                    type: "image_url",
                    image_url: {
                        url: part.url ?? `data:${part.mimeType ?? "image/png"};base64,${part.data}`,
                    },
                };
            case "file":
                // Document input (PDF) — supported by the recent models; a model that
                // does not accept it answers with a clear provider error. There is no
                // URL form: it has been inlined by `normalizeMessages`.
                return {
                    type: "file",
                    file: {
                        filename: part.name ?? "document.pdf",
                        file_data: part.url ?? `data:${part.mimeType ?? "application/pdf"};base64,${part.data}`,
                    },
                };
            default:
                // `tool-call` / `tool-result` parts are hoisted by `normalizeMessages`
                // before this point — reaching one here is a bug, not a payload
                throw unsupportedPart(part);
        }
    });
}

/** A tool message's text, with a marker for the media a text-only protocol cannot take. */
function toolText(content: string | AgentMediaPart[]): string {
    if (typeof content === "string") return content;
    return content.map((part) => {
        switch (part.type) {
            case "text":
                return part.text;
            case "image":
                return `[image: ${part.mimeType ?? "image/png"}]`;
            case "file":
                return `[file: ${part.name ?? part.mimeType ?? "file"}]`;
            default:
                return "";
        }
    }).filter(Boolean).join("\n");
}

/** `AgentMessage[]` → OpenAI `messages[]`. */
function openaiMessages(system: string | undefined, messages: AgentMessage[]): any[] {
    const out: any[] = [];
    if (system) out.push({ role: "system", content: system });
    for (const message of messages) {
        const name = message.name ? { name: message.name } : {};
        switch (message.role) {
            case "system":
            case "developer":
                // `developer` is OpenAI's own role — passed through as such
                out.push({ role: message.role, content: message.content, ...name });
                break;
            case "user":
                out.push({ role: "user", content: openaiContent(message.content), ...name });
                break;
            case "assistant": {
                const msg: any = { role: "assistant", content: message.content ?? null, ...name };
                if (message.toolCalls?.length) {
                    msg.tool_calls = message.toolCalls.map((call) => ({
                        id: call.id,
                        type: "function",
                        function: { name: call.name, arguments: call.argsText ?? JSON.stringify(call.args ?? {}) },
                    }));
                }
                out.push(msg);
                break;
            }
            case "tool":
                // OpenAI's tool message is text-only: a media result arrives as a marker
                out.push({ role: "tool", tool_call_id: message.toolCallId, content: toolText(message.content) });
                break;
        }
    }
    return out;
}

function anthropicContent(content: string | AgentMediaPart[]): any {
    if (typeof content === "string") return [{ type: "text", text: content }];
    return content.map((part) => {
        switch (part.type) {
            case "text":
                return { type: "text", text: part.text };
            case "image":
                return {
                    type: "image",
                    source: part.url
                        ? { type: "url", url: part.url }
                        : { type: "base64", media_type: part.mimeType ?? "image/png", data: part.data },
                };
            case "file":
                return {
                    type: "document",
                    source: part.url
                        ? { type: "url", url: part.url }
                        : { type: "base64", media_type: part.mimeType ?? "application/pdf", data: part.data },
                };
            default:
                throw unsupportedPart(part);
        }
    });
}

/**
 * `AgentMessage[]` → Anthropic `messages[]`.
 *
 * Two structural differences with OpenAI: `system` is out of band (returned
 * separately) and a tool result is a **user** message holding `tool_result`
 * blocks — consecutive results are merged into a single turn. A `developer`
 * message joins the system prompt, and a message `name` is dropped (the API has
 * no such field).
 */
function anthropicMessages(messages: AgentMessage[]): { system: string | undefined; messages: any[] } {
    const out: any[] = [];
    const systems: string[] = [];

    for (const message of messages) {
        switch (message.role) {
            case "system":
            case "developer":
                systems.push(message.content);
                break;
            case "user":
                out.push({ role: "user", content: anthropicContent(message.content) });
                break;
            case "assistant": {
                // The thinking blocks come first and **as returned**: Anthropic rejects a
                // tool round whose assistant turn lost its signed reasoning blocks.
                // Hosted-tool blocks (`server_tool_use`, results) are echoed verbatim.
                const blocks: any[] = [...(message.providerItems ?? []), ...(message.thinking ?? [])];
                if (message.content) blocks.push({ type: "text", text: message.content });
                for (const call of message.toolCalls ?? []) {
                    blocks.push({ type: "tool_use", id: call.id, name: call.name, input: call.args ?? {} });
                }
                out.push({ role: "assistant", content: blocks.length ? blocks : [{ type: "text", text: "" }] });
                break;
            }
            case "tool": {
                // A string stays a string; a part array (text + image/document) is
                // converted block by block — `tool_result` accepts both.
                const block: any = {
                    type: "tool_result",
                    tool_use_id: message.toolCallId,
                    content: typeof message.content === "string" ? message.content : anthropicContent(message.content),
                };
                if (message.isError) block.is_error = true;
                const last = out[out.length - 1];
                if (last?.role === "user" && Array.isArray(last.content)
                    && last.content.every((b: any) => b.type === "tool_result")) {
                    last.content.push(block);
                } else {
                    out.push({ role: "user", content: [block] });
                }
                break;
            }
        }
    }

    return { system: systems.length ? systems.join("\n\n") : undefined, messages: out };
}

function openaiToolSpecs(tools: AgentToolSpec[], strict = false): any[] {
    return tools.map((tool) => ({
        type: "function",
        function: {
            name: tool.name,
            description: tool.description,
            parameters: strict ? strictSchema(tool.parameters) : tool.parameters,
            ...(strict ? { strict: true } : {}),
        },
    }));
}

function anthropicToolSpecs(tools: AgentToolSpec[]): any[] {
    return tools.map((tool) => ({
        name: tool.name,
        description: tool.description,
        input_schema: tool.parameters,
    }));
}

/** Extended thinking, normalized: an effort level and/or an Anthropic token budget. */
function thinkingOf(thinking?: AgentThinking): { effort: "low" | "medium" | "high"; budgetTokens: number } | null {
    if (!thinking) return null;
    if (thinking === true) return { effort: "medium", budgetTokens: 4_096 };
    if (thinking === "low") return { effort: "low", budgetTokens: 2_048 };
    if (thinking === "medium") return { effort: "medium", budgetTokens: 4_096 };
    if (thinking === "high") return { effort: "high", budgetTokens: 8_192 };

    const budgetTokens = Number((thinking as { budgetTokens?: number })?.budgetTokens);
    if (!Number.isFinite(budgetTokens) || budgetTokens < 1_024) {
        throw new AppError("`thinking.budgetTokens` must be at least 1024", {
            status: 400, code: "AGENT_THINKING_INVALID",
        });
    }
    // OpenAI-compatible endpoints only know levels — pick the closest one
    const effort = budgetTokens <= 2_048 ? "low" : budgetTokens <= 8_192 ? "medium" : "high";
    return { effort, budgetTokens };
}

/** The maximum, forced-tool name an Anthropic run uses for structured output. */
const SCHEMA_TOOL = "structured_output";
/**
 * A gateway that does not know `response_format.json_schema` refuses the request
 * with a 400 that names it — that is the only case we downgrade for.
 */
const SCHEMA_UNSUPPORTED = /response_format|json_schema|json mode/i;

/** `tool_choice` — the one place the two vocabularies differ. */
function openaiToolChoice(choice?: AgentToolChoice): any | undefined {
    if (!choice || choice === "auto") return undefined;
    if (choice === "none" || choice === "required") return choice;
    return { type: "function", function: { name: choice.name } };
}

function anthropicToolChoice(choice?: AgentToolChoice): any | undefined {
    if (!choice || choice === "auto") return undefined;
    if (choice === "none") return { type: "none" };
    if (choice === "required") return { type: "any" };
    return { type: "tool", name: choice.name };
}

/** Provider-specific finish reasons → the normalized vocabulary. */
function normalizeFinishReason(reason: string | null | undefined): string {
    switch (reason) {
        case "tool_calls":
        case "tool_use":
            return "tool_use";
        case "end_turn":
        case "stop_sequence":
        case "stop":
            return "stop";
        case "max_tokens":
        case "length":
            return "length";
        case "content_filter":
            return "content_filter";
        case null:
        case undefined:
            return "stop";
        default:
            return reason;
    }
}

function mapUsage(raw: any, protocol: AgentProtocol): AgentUsage {
    if (!raw) return { ...EMPTY_USAGE };
    // Anthropic and Responses spell them `input_tokens` / `output_tokens`;
    // Chat Completions spells them `prompt_tokens` / `completion_tokens`
    const input = raw.input_tokens ?? raw.prompt_tokens;
    const output = raw.output_tokens ?? raw.completion_tokens;
    const inputTokens = Number(input ?? 0);
    const outputTokens = Number(output ?? 0);
    return {
        inputTokens,
        outputTokens,
        totalTokens: Number(raw.total_tokens ?? inputTokens + outputTokens),
        requests: 1,
    };
}

// ─── HTTP + SSE ──────────────────────────────────────────────────────────

function providerErrorMessage(body: string, status: number): string {
    try {
        const parsed = JSON.parse(body);
        const message = parsed?.error?.message ?? parsed?.message ?? parsed?.error;
        if (typeof message === "string" && message) return message;
    } catch {
        // not JSON — fall through to the raw body
    }
    return body.slice(0, 500) || `HTTP ${status}`;
}

// ─── Rate limit awareness (F14) ───────────────────────────────────────────

/** Base delay of the exponential backoff, before jitter. */
const RETRY_BASE_MS = 250;
/** A `Retry-After` larger than this is capped — a provider must not park a run for hours. */
const RETRY_MAX_WAIT_MS = 60_000;

/**
 * `Retry-After` → milliseconds. The header is a number of seconds
 * (`Retry-After: 2`) or an HTTP date. `null` when absent or unreadable.
 */
function parseRetryAfter(headers: Headers | undefined | null): number | null {
    const raw = headers?.get?.("retry-after")?.trim();
    if (!raw) return null;
    const seconds = Number(raw);
    if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
    const at = Date.parse(raw);
    if (Number.isFinite(at)) return Math.max(0, at - Date.now());
    return null;
}

/** Delay before the next attempt: `Retry-After` first, exponential otherwise, then jitter. */
function retryDelay(attempt: number, retryAfterMs: number | null): number {
    const base = retryAfterMs !== null ? retryAfterMs : RETRY_BASE_MS * Math.pow(2, attempt);
    return Math.min(Math.max(base, 0), RETRY_MAX_WAIT_MS) + Math.floor(Math.random() * 100);
}

/** One token bucket per provider origin — `options.rateLimit` (requests per minute). */
type TokenBucket = { tokens: number; updatedAt: number; rpm: number };
const rateBuckets = new Map<string, TokenBucket>();

/**
 * Wait until the provider's bucket gives a token. `limit` is requests per minute
 * (a number) or `{ rpm, burst }`; unset disables the bucket. The burst defaults to
 * `max(1, ceil(rpm / 6))` (six seconds of budget).
 */
async function waitForToken(url: string, limit: number | { rpm?: number; burst?: number } | undefined): Promise<void> {
    const rpm = typeof limit === "number" ? limit : limit?.rpm;
    if (!rpm || rpm <= 0) return;
    const burst = (typeof limit === "object" && limit?.burst) || Math.max(1, Math.ceil(rpm / 6));
    let key: string;
    try { key = new URL(url).origin; } catch { key = url; }

    const now = Date.now();
    let bucket = rateBuckets.get(key);
    if (!bucket) { bucket = { tokens: burst, updatedAt: now, rpm }; rateBuckets.set(key, bucket); }
    bucket.rpm = rpm;
    bucket.tokens = Math.min(burst, bucket.tokens + ((now - bucket.updatedAt) / 60_000) * rpm);
    bucket.updatedAt = now;

    if (bucket.tokens >= 1) { bucket.tokens -= 1; return; }
    await Bun.sleep(Math.ceil(((1 - bucket.tokens) / rpm) * 60_000));
    bucket.tokens = 0;
    bucket.updatedAt = Date.now();
}

/**
 * Fetch with retries on network failures, 429 and 5xx.
 * HTTP-specific (it inspects the status code), unlike the replication retry.
 *
 * F14 — a 429/503 honours the provider's `Retry-After` (capped) instead of a fixed
 * delay, every wait is jittered so parallel runs do not retry in lock-step, and an
 * optional token bucket (`provider.options.rateLimit`, requests per minute) spaces
 * the calls of one provider origin before they reach it.
 */
async function fetchWithRetry(
    url: string,
    init: RequestInit,
    provider: AgentProvider,
    protocol: AgentProtocol,
): Promise<Response> {
    const options = provider.options ?? {};
    const retries = options.retries ?? DEFAULT_RETRIES;
    const timeout = options.timeout ?? DEFAULT_TIMEOUT;
    const callerSignal = init.signal ?? undefined;
    let lastError: any;

    for (let attempt = 0; attempt <= retries; attempt++) {
        if (callerSignal?.aborted) throw abortedError();
        if (attempt === 0) await waitForToken(url, (options as any).rateLimit);
        const signal = AbortSignal.any([AbortSignal.timeout(timeout), ...(callerSignal ? [callerSignal] : [])]);
        let retryAfter: number | null = null;
        try {
            const response = await fetch(url, { ...init, signal });
            if (response.status === 429 || response.status >= 500) {
                retryAfter = parseRetryAfter(response.headers);
                const body = await response.text().catch(() => "");
                lastError = new AppError(`Provider error (${response.status}): ${providerErrorMessage(body, response.status)}`, {
                    status: 502,
                    code: "AGENT_PROVIDER_ERROR",
                    reason: {
                        provider: protocol,
                        status: response.status,
                        ...(retryAfter !== null ? { retryAfterMs: retryAfter } : {}),
                    },
                });
            } else {
                return response;
            }
        } catch (err: any) {
            if (callerSignal?.aborted) throw abortedError();
            if (err instanceof AppError) lastError = err;
            if (err?.name === "TimeoutError" || err?.name === "AbortError") {
                throw new AppError(`Provider '${provider.model}' timed out after ${timeout}ms`, {
                    status: 504,
                    code: "AGENT_PROVIDER_TIMEOUT",
                });
            } else {
                lastError = new AppError(`Provider request failed: ${err?.message ?? err}`, {
                    status: 502,
                    code: "AGENT_PROVIDER_ERROR",
                });
            }
        }

        if (attempt < retries) {
            await Bun.sleep(retryDelay(attempt, retryAfter));
            retryAfter = null;
        }
    }

    throw lastError;
}

function abortedError(): AppError {
    return new AppError("Agent run aborted", { status: 499, code: "AGENT_ABORTED" });
}

/** Read a `text/event-stream` body and yield the `data:` payloads. */
async function* sseData(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
    const decoder = new TextDecoder();
    const separator = /\r?\n\r?\n/;
    let buffer = "";

    for await (const chunk of body as any) {
        buffer += decoder.decode(chunk as Uint8Array, { stream: true });
        let match: RegExpMatchArray | null;
        while ((match = separator.exec(buffer)) !== null) {
            const start = match.index ?? 0;
            const block = buffer.slice(0, start);
            buffer = buffer.slice(start + match[0].length);
            const data = block
                .split(/\r?\n/)
                .filter((line) => line.startsWith("data:"))
                .map((line) => line.slice(5).trim())
                .join("\n");
            if (data) yield data;
        }
    }

    const tail = buffer
        .split(/\r?\n/)
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trim())
        .join("\n");
    if (tail) yield tail;
}

/** An error event sent by the provider in the middle of a stream. */
function streamError(payload: any, protocol: AgentProtocol): AppError | null {
    const message = payload?.error?.message ?? (typeof payload?.error === "string" ? payload.error : null);
    if (!message) return null;
    return new AppError(`Provider stream error: ${message}`, {
        status: 502,
        code: "AGENT_PROVIDER_ERROR",
        reason: { provider: protocol },
    });
}

/**
 * Hosted tools (`web_search`, `file_search`, `code_interpreter`) are an
 * `openai-responses` capability. Any other protocol **refuses** the run rather
 * than silently dropping the tools — a capability that does nothing is worse than
 * an error the caller can read.
 */
function assertCapabilities(protocol: AgentProtocol, capabilities?: AgentCapabilities): void {
    if (!capabilities) return;
    const unsupported: string[] = [];
    if (capabilities.webSearch && protocol !== "openai-responses" && protocol !== "anthropic") {
        unsupported.push("webSearch");
    }
    if (capabilities.fileSearch && protocol !== "openai-responses") {
        unsupported.push("fileSearch");
    }
    if (capabilities.codeExecution && protocol !== "openai-responses" && protocol !== "anthropic") {
        unsupported.push("codeExecution");
    }
    if (unsupported.length) {
        throw new AppError(
            `Capability not supported by '${protocol}': ${unsupported.join(", ")} — use 'openai-responses' (web/file search, code) or 'anthropic' (web search, code), or an MCP tool`,
            { status: 500, code: "AGENT_CAPABILITY_UNSUPPORTED" },
        );
    }
}

// ─── OpenAI-compatible adapter ───────────────────────────────────────────

function openaiAdapter(provider: AgentProvider, protocol: AgentProtocol): ModelAdapter {
    const baseUrl = resolveBaseUrl(provider, protocol);
    const url = `${baseUrl}/chat/completions`;
    const options = provider.options ?? {};

    const headers = (): Record<string, string> => ({
        "Content-Type": "application/json",
        Authorization: `Bearer ${resolveApiKey(provider, protocol)}`,
        ...(provider.headers ?? {}),
    });

    const body = (
        req: ModelChatRequest,
        stream: boolean,
        opts: { downgradeSchema?: boolean; strict?: boolean } = {},
    ): any => {
        const strict = opts.strict ?? req.strict === true;
        const payload: any = {
            model: provider.model,
            messages: openaiMessages(req.system, req.messages),
            max_tokens: req.maxTokens ?? options.maxTokens ?? DEFAULT_MAX_TOKENS,
        };
        if (req.tools?.length) {
            payload.tools = openaiToolSpecs(req.tools, strict);
            payload.tool_choice = openaiToolChoice(req.toolChoice) ?? "auto";
        }
        const thinking = thinkingOf(req.thinking);
        if (thinking) payload.reasoning_effort = thinking.effort;
        const temperature = req.temperature ?? options.temperature;
        if (temperature !== undefined) payload.temperature = temperature;
        if (options.topP !== undefined) payload.top_p = options.topP;
        // `json_schema` is the real constraint (the gateway validates against it);
        // `json_object` only says "an object" and leaves the shape to the prompt
        if (req.jsonSchema && !opts.downgradeSchema) {
            payload.response_format = {
                type: "json_schema",
                json_schema: {
                    name: req.jsonSchema.name,
                    ...(req.jsonSchema.description ? { description: req.jsonSchema.description } : {}),
                    schema: strict ? strictSchema(req.jsonSchema.schema) : req.jsonSchema.schema,
                    ...(strict ? { strict: true } : {}),
                },
            };
        } else if (req.json) {
            payload.response_format = { type: "json_object" };
        }
        if (stream) {
            payload.stream = true;
            payload.stream_options = { include_usage: true };
        }
        return payload;
    };

    /**
     * POST the request, downgrading a rejected `json_schema` **once**. OpenAI-compatible
     * gateways are of very uneven quality: one that refuses the field still answers
     * `json_object`, and the schema is then only enforced by the prompt and the repair
     * turn — better than failing the run.
     */
    const post = async (req: ModelChatRequest, stream: boolean): Promise<Response> => {
        const send = (opts: { downgradeSchema?: boolean; strict?: boolean }) => fetchWithRetry(url, {
            method: "POST",
            headers: headers(),
            body: JSON.stringify(body(req, stream, opts)),
            signal: req.signal,
        }, provider, protocol);
        const rebuild = (response: Response, text: string) =>
            new Response(text, { status: response.status, headers: { "Content-Type": "application/json" } });

        let strict = req.strict === true;
        let response = await send({ strict });

        // A gateway may know `json_schema` but not `strict`: retry once without it
        if (response.status === 400 && strict) {
            const text = await response.text().catch(() => "");
            if (/strict/i.test(text)) {
                logger.file("warn", "agent: provider refused strict schemas, retrying without", {
                    model: provider.model,
                    provider: protocol,
                });
                strict = false;
                response = await send({ strict });
            } else if (!req.jsonSchema || !SCHEMA_UNSUPPORTED.test(text)) {
                // Not about strict, not about the schema — hand the error back as it came
                return rebuild(response, text);
            } else {
                // The schema itself was refused — downgrade it, keep the rest
                logger.file("warn", "agent: provider refused json_schema, retrying with json_object", {
                    model: provider.model,
                    provider: protocol,
                });
                return send({ downgradeSchema: true, strict });
            }
        }

        if (response.ok || !req.jsonSchema || response.status !== 400) return response;

        const text = await response.text().catch(() => "");
        // Not about the schema — hand the error back as it came
        if (!SCHEMA_UNSUPPORTED.test(text)) return rebuild(response, text);

        logger.file("warn", "agent: provider refused json_schema, retrying with json_object", {
            model: provider.model,
            provider: protocol,
        });
        return send({ downgradeSchema: true, strict });
    };

    return {
        protocol,
        model: provider.model,

        async chat(req) {
            const response = await post(req, false);

            if (!response.ok) {
                const text = await response.text().catch(() => "");
                throw new AppError(`Provider error (${response.status}): ${providerErrorMessage(text, response.status)}`, {
                    status: 502,
                    code: "AGENT_PROVIDER_ERROR",
                    reason: { provider: protocol, status: response.status },
                });
            }

            const raw: any = await response.json();
            const choice = raw?.choices?.[0];
            const toolCalls = (choice?.message?.tool_calls ?? []).map((call: any, index: number) => ({
                id: call?.id ?? `call_${index}`,
                name: call?.function?.name ?? "unknown",
                argsText: call?.function?.arguments ?? "{}",
            }));

            return {
                text: typeof choice?.message?.content === "string" ? choice.message.content : "",
                // Reasoning models on OpenAI-compatible gateways (DeepSeek, Groq…) use
                // `reasoning_content` — never mixed with the answer
                ...(typeof choice?.message?.reasoning_content === "string" && choice.message.reasoning_content
                    ? { reasoning: choice.message.reasoning_content }
                    : {}),
                toolCalls,
                finishReason: normalizeFinishReason(choice?.finish_reason),
                usage: mapUsage(raw?.usage, protocol),
                raw,
            };
        },

        async *chatStream(req) {
            const response = await post(req, true);

            if (!response.ok || !response.body) {
                const text = await response.text().catch(() => "");
                throw new AppError(`Provider error (${response.status}): ${providerErrorMessage(text, response.status)}`, {
                    status: 502,
                    code: "AGENT_PROVIDER_ERROR",
                    reason: { provider: protocol, status: response.status },
                });
            }

            for await (const data of sseData(response.body)) {
                if (data === "[DONE]") return;
                let payload: any;
                try {
                    payload = JSON.parse(data);
                } catch {
                    continue;
                }
                const error = streamError(payload, protocol);
                if (error) throw error;

                const choice = payload?.choices?.[0];
                const delta = choice?.delta;
                if (typeof delta?.content === "string" && delta.content) {
                    yield { type: "text", text: delta.content };
                }
                if (typeof delta?.reasoning_content === "string" && delta.reasoning_content) {
                    yield { type: "reasoning", text: delta.reasoning_content };
                }
                for (const call of delta?.tool_calls ?? []) {
                    const index = call?.index ?? 0;
                    const argsText = call?.function?.arguments;
                    if (call?.id || call?.function?.name || argsText) {
                        yield {
                            type: "tool_call",
                            index,
                            ...(call?.id ? { id: call.id } : {}),
                            ...(call?.function?.name ? { name: call.function.name } : {}),
                            ...(argsText ? { argsText } : {}),
                        };
                    }
                }
                if (payload?.usage) yield { type: "usage", usage: mapUsage(payload.usage, protocol) };
                if (choice?.finish_reason) yield { type: "finish", finishReason: normalizeFinishReason(choice.finish_reason) };
            }
        },
    };
}

// ─── Anthropic adapter ───────────────────────────────────────────────────

/** One Anthropic citation block → our portable citation. */
function anthropicCitation(entry: any): AgentCitation | null {
    if (!entry) return null;
    if (typeof entry.url === "string") {
        return {
            kind: "url",
            url: entry.url,
            ...(entry.title ? { title: entry.title } : {}),
            ...(typeof entry.cited_text === "string" ? { text: entry.cited_text } : {}),
        };
    }
    if (typeof entry.cited_text === "string") {
        return {
            kind: "file",
            ...(entry.document_title ? { filename: entry.document_title } : {}),
            text: entry.cited_text,
            ...(Number.isFinite(entry.start_char_index) ? { startIndex: entry.start_char_index } : {}),
            ...(Number.isFinite(entry.end_char_index) ? { endIndex: entry.end_char_index } : {}),
        };
    }
    if (typeof entry.title === "string") return { kind: "file", filename: entry.title };
    return null;
}

/**
 * Anthropic's hosted-tool blocks: `server_tool_use` + `web_search_tool_result` /
 * `code_execution_tool_result`. The blocks are kept raw (a replay must echo them),
 * and their citations/artifacts are surfaced.
 */
function anthropicHostedBlocks(blocks: any[]): {
    citations: AgentCitation[];
    artifacts: AgentArtifact[];
    providerItems: any[];
    hosted: { webSearch: number; codeExecution: number };
} {
    const citations: AgentCitation[] = [];
    const artifacts: AgentArtifact[] = [];
    const providerItems: any[] = [];
    const hosted = { webSearch: 0, codeExecution: 0 };

    for (const block of blocks) {
        switch (block?.type) {
            case "server_tool_use":
                providerItems.push(block);
                if (block.name === "web_search") hosted.webSearch += 1;
                if (typeof block.name === "string" && block.name.includes("code")) hosted.codeExecution += 1;
                break;
            case "web_search_tool_result":
                providerItems.push(block);
                for (const entry of block.content ?? []) {
                    const citation = anthropicCitation(entry);
                    if (citation) citations.push(citation);
                }
                break;
            case "code_execution_tool_result":
            case "bash_code_execution_tool_result": {
                providerItems.push(block);
                const content = block.content;
                const entries = Array.isArray(content) ? content : content ? [content] : [];
                for (const entry of entries) {
                    if (typeof entry?.stdout === "string" || typeof entry?.stderr === "string") {
                        const text = [entry.stdout, entry.stderr].filter(Boolean).join("\n");
                        if (text) artifacts.push({ kind: "log", text });
                    }
                    for (const out of entry?.content ?? []) {
                        if (out?.file_id) {
                            artifacts.push({
                                kind: "file",
                                fileId: out.file_id,
                                ...(out.mime_type ? { mimeType: out.mime_type } : {}),
                            });
                        }
                    }
                }
                break;
            }
        }
    }
    return { citations, artifacts, providerItems, hosted };
}

function anthropicAdapter(provider: AgentProvider, protocol: AgentProtocol): ModelAdapter {
    const baseUrl = resolveBaseUrl(provider, protocol);
    const url = `${baseUrl}/v1/messages`;
    const options = provider.options ?? {};

    const headers = (): Record<string, string> => ({
        "Content-Type": "application/json",
        "x-api-key": resolveApiKey(provider, protocol),
        "anthropic-version": "2023-06-01",
        ...(provider.headers ?? {}),
    });

    /**
     * Does this run ask for a schema, and can Anthropic honour it? A forced tool is
     * incompatible with extended thinking (the API refuses `tool_choice` then) — the
     * schema is still asked for in the prompt, and the repair turn still validates.
     */
    const wantsSchema = (req: ModelChatRequest): boolean => !!req.jsonSchema && !thinkingOf(req.thinking);

    const body = (req: ModelChatRequest, stream: boolean): any => {
        const converted = anthropicMessages(req.messages);
        const system = [req.system, converted.system].filter(Boolean).join("\n\n");
        const thinking = thinkingOf(req.thinking);
        const maxTokens = req.maxTokens ?? options.maxTokens ?? DEFAULT_MAX_TOKENS;

        const payload: any = {
            model: provider.model,
            messages: converted.messages,
            // `max_tokens` is REQUIRED by the Messages API — and must stay **above**
            // the thinking budget, so it is raised rather than refused
            max_tokens: thinking && maxTokens <= thinking.budgetTokens
                ? thinking.budgetTokens + 1_024
                : maxTokens,
        };
        if (system) {
            // A prompt-cache breakpoint: everything up to here (instructions, skills,
            // working memory, tools) is billed once instead of on every run
            payload.system = options.cache
                ? [{ type: "text", text: system, cache_control: { type: "ephemeral" } }]
                : system;
        }

        // The Messages API has no `response_format`: the schema is carried by a tool
        // the model is **forced** to call, and the adapter turns that call into text
        const schemaTool = wantsSchema(req)
            ? [{ name: SCHEMA_TOOL, description: "Return the answer as a JSON object matching the schema.", input_schema: req.jsonSchema!.schema }]
            : [];
        // Hosted server tools — Anthropic runs them; they are not function tools
        const serverTools: any[] = [];
        const capabilities = provider.capabilities;
        if (capabilities?.webSearch) {
            const allowed = typeof capabilities.webSearch === "object"
                ? capabilities.webSearch.allowedDomains
                : undefined;
            serverTools.push({
                type: "web_search_20250305",
                name: "web_search",
                ...(allowed?.length ? { allowed_domains: allowed } : {}),
            });
        }
        if (capabilities?.codeExecution) {
            serverTools.push({ type: "code_execution_20250522", name: "code_execution" });
        }
        const specs = [
            ...(req.tools?.length ? anthropicToolSpecs(req.tools) : []),
            ...serverTools,
            ...schemaTool,
        ];
        if (specs.length) {
            payload.tools = options.cache
                ? [...specs.slice(0, -1), { ...specs[specs.length - 1]!, cache_control: { type: "ephemeral" } }]
                : specs;
            const toolChoice = schemaTool.length
                ? { type: "tool", name: SCHEMA_TOOL }
                : anthropicToolChoice(req.toolChoice);
            if (toolChoice) payload.tool_choice = toolChoice;
        }
        if (thinking) payload.thinking = { type: "enabled", budget_tokens: thinking.budgetTokens };
        const temperature = req.temperature ?? options.temperature;
        // Extended thinking requires the default temperature (1)
        if (temperature !== undefined && !thinking) payload.temperature = temperature;
        if (options.topP !== undefined) payload.top_p = options.topP;
        if (stream) payload.stream = true;
        return payload;
    };

    return {
        protocol,
        model: provider.model,

        async chat(req) {
            const response = await fetchWithRetry(url, {
                method: "POST",
                headers: headers(),
                body: JSON.stringify(body(req, false)),
                signal: req.signal,
            }, provider, protocol);

            if (!response.ok) {
                const text = await response.text().catch(() => "");
                throw new AppError(`Provider error (${response.status}): ${providerErrorMessage(text, response.status)}`, {
                    status: 502,
                    code: "AGENT_PROVIDER_ERROR",
                    reason: { provider: protocol, status: response.status },
                });
            }

            const raw: any = await response.json();
            const blocks: any[] = Array.isArray(raw?.content) ? raw.content : [];
            const hosted = anthropicHostedBlocks(blocks);
            const calls = blocks
                .filter((block) => block?.type === "tool_use")
                .map((block: any, index: number) => ({
                    id: block?.id ?? `toolu_${index}`,
                    name: block?.name ?? "unknown",
                    argsText: JSON.stringify(block?.input ?? {}),
                }));

            // The forced schema tool **is** the answer: it becomes the text, so the
            // runtime never sees a tool call it would try to execute
            const forced = wantsSchema(req) ? calls.find((call) => call.name === SCHEMA_TOOL) : undefined;
            const toolCalls = forced ? calls.filter((call) => call !== forced) : calls;

            // Text-block citations (`citations` on the block) join the hosted ones
            const textCitations = blocks
                .filter((block) => block?.type === "text")
                .flatMap((block) => block.citations ?? [])
                .map(anthropicCitation)
                .filter((citation: AgentCitation | null): citation is AgentCitation => citation !== null);

            return {
                text: forced
                    ? forced.argsText
                    : blocks.filter((block) => block?.type === "text").map((block) => block.text).join(""),
                toolCalls,
                ...(hosted.providerItems.length ? { providerItems: hosted.providerItems } : {}),
                ...(hosted.citations.length || textCitations.length
                    ? { citations: [...hosted.citations, ...textCitations] }
                    : {}),
                ...(hosted.artifacts.length ? { artifacts: hosted.artifacts } : {}),
                ...(hosted.hosted.webSearch || hosted.hosted.codeExecution ? { hosted: hosted.hosted } : {}),
                // The raw blocks are kept: a tool round must echo the **signed** ones back
                ...(blocks.some((block) => block?.type === "thinking" || block?.type === "redacted_thinking")
                    ? {
                        thinking: blocks.filter((block) =>
                            block?.type === "thinking" || block?.type === "redacted_thinking"),
                        reasoning: blocks
                            .filter((block) => block?.type === "thinking")
                            .map((block) => block.thinking)
                            .join(""),
                    }
                    : {}),
                finishReason: normalizeFinishReason(raw?.stop_reason),
                usage: mapUsage(raw?.usage, protocol),
                raw,
            };
        },

        async *chatStream(req) {
            // Thinking blocks, accumulated by index — signatures included, so the run
            // can echo them back if the model then asks for a tool
            const thinking = new Map<number, any>();
            // Hosted-tool blocks (`server_tool_use`, results) — collected whole
            const serverBlocks: any[] = [];
            // Index of the forced schema tool, whose deltas are the answer itself
            let schemaBlock: number | null = null;

            const response = await fetchWithRetry(url, {
                method: "POST",
                headers: headers(),
                body: JSON.stringify(body(req, true)),
                signal: req.signal,
            }, provider, protocol);

            if (!response.ok || !response.body) {
                const text = await response.text().catch(() => "");
                throw new AppError(`Provider error (${response.status}): ${providerErrorMessage(text, response.status)}`, {
                    status: 502,
                    code: "AGENT_PROVIDER_ERROR",
                    reason: { provider: protocol, status: response.status },
                });
            }

            for await (const data of sseData(response.body)) {
                let payload: any;
                try {
                    payload = JSON.parse(data);
                } catch {
                    continue;
                }
                const error = streamError(payload, protocol);
                if (error) throw error;

                switch (payload?.type) {
                    case "message_start": {
                        const usage = payload?.message?.usage;
                        // Only the keys actually reported: the agent merges the partials
                        // (input at the start, output at the end) instead of overwriting.
                        if (usage) yield { type: "usage", usage: { inputTokens: Number(usage.input_tokens ?? 0) } };
                        break;
                    }
                    case "content_block_start": {
                        const block = payload?.content_block;
                        const index = payload?.index ?? 0;
                        if (block?.type === "tool_use") {
                            // A forced schema call streams its JSON like any tool call — and
                            // is surfaced as text instead, see `chat()`
                            if (wantsSchema(req) && block.name === SCHEMA_TOOL) {
                                schemaBlock = index;
                                break;
                            }
                            yield {
                                type: "tool_call",
                                index,
                                ...(block.id ? { id: block.id } : {}),
                                ...(block.name ? { name: block.name } : {}),
                            };
                        } else if (block?.type === "thinking") {
                            // A reasoning block: text and signature arrive as deltas
                            thinking.set(index, { type: "thinking", thinking: "" });
                        } else if (block?.type === "redacted_thinking" && block.data) {
                            thinking.set(index, { type: "redacted_thinking", data: block.data });
                        } else if (block?.type === "server_tool_use"
                            || block?.type === "web_search_tool_result"
                            || block?.type === "code_execution_tool_result"
                            || block?.type === "bash_code_execution_tool_result") {
                            // Anthropic ran the tool: keep the block, do not execute it
                            if (block) serverBlocks.push(block);
                        }
                        break;
                    }
                    case "content_block_delta": {
                        const delta = payload?.delta;
                        const index = payload?.index ?? 0;
                        if (delta?.type === "text_delta" && delta.text) {
                            yield { type: "text", text: delta.text };
                        } else if (delta?.type === "thinking_delta" && delta.thinking) {
                            const block = thinking.get(index) ?? { type: "thinking", thinking: "" };
                            block.thinking = `${block.thinking ?? ""}${delta.thinking}`;
                            thinking.set(index, block);
                            yield { type: "reasoning", text: delta.thinking };
                        } else if (delta?.type === "signature_delta" && delta.signature) {
                            const block = thinking.get(index) ?? { type: "thinking", thinking: "" };
                            block.signature = delta.signature;
                            thinking.set(index, block);
                        } else if (delta?.type === "citations_delta" && delta.citation) {
                            const citation = anthropicCitation(delta.citation);
                            if (citation) yield { type: "citation", citation };
                        } else if (delta?.type === "input_json_delta" && delta.partial_json) {
                            // The schema tool's JSON is the answer, token by token
                            if (index === schemaBlock) {
                                yield { type: "text", text: delta.partial_json };
                                break;
                            }
                            yield { type: "tool_call", index, argsText: delta.partial_json };
                        }
                        break;
                    }
                    case "message_delta": {
                        if (payload?.usage) {
                            yield { type: "usage", usage: { outputTokens: Number(payload.usage.output_tokens ?? 0) } };
                        }
                        if (payload?.delta?.stop_reason) {
                            yield { type: "finish", finishReason: normalizeFinishReason(payload.delta.stop_reason) };
                        }
                        break;
                    }
                    case "error":
                        throw new AppError(`Provider stream error: ${payload?.error?.message ?? "unknown"}`, {
                            status: 502,
                            code: "AGENT_PROVIDER_ERROR",
                            reason: { provider: protocol },
                        });
                }
            }

            // Hosted-tool results are whole at the end of the message
            const hosted = anthropicHostedBlocks(serverBlocks);
            if (hosted.providerItems.length) yield { type: "provider_items", items: hosted.providerItems };
            for (const artifact of hosted.artifacts) yield { type: "artifact", artifact };
            if (!hosted.citations.length) {
                // Citations of text blocks arrive as `citations_delta`; those of the
                // server results are only known now
            } else {
                for (const citation of hosted.citations) yield { type: "citation", citation };
            }
            if (hosted.hosted.webSearch || hosted.hosted.codeExecution) {
                yield { type: "hosted", hosted: hosted.hosted };
            }

            // The reasoning blocks, whole and signed — what a tool round must echo
            if (thinking.size) {
                yield {
                    type: "thinking_blocks",
                    blocks: [...thinking.entries()].sort((a, b) => a[0] - b[0]).map(([, block]) => block),
                };
            }
        },
    };
}

// ─── Entry point ─────────────────────────────────────────────────────────

/**
 * Build the adapter for a provider — resolves the key, the base URL and the
 * defaults once, so a run never re-reads the environment.
 */

// ─── OpenAI Responses adapter ────────────────────────────────────────────

/**
 * In-process state of `previous_response_id`, by `stateKey` (agent + thread).
 *
 * The Responses API can hold the conversation server-side; we only keep the id of
 * the last response and how many messages it already covers. It is **not durable**
 * across processes — the durable half stays our own memory store, and `store:false`
 * (the default) never uses it.
 */
type ResponsesState = { responseId: string; sentCount: number };
const responsesState = new Map<string, ResponsesState>();
const RESPONSES_STATE_MAX = 1_000;

/** Forget the Responses state of one conversation (or all of them). */
function resetResponsesState(key?: string): void {
    if (key === undefined) responsesState.clear();
    else responsesState.delete(key);
}

/** A content part in the Responses input format (`input_text`, `input_image`…). */
function responsesContent(content: string | AgentMediaPart[]): any {
    if (typeof content === "string") return content;
    return content.map((part) => {
        switch (part.type) {
            case "text":
                return { type: "input_text", text: part.text };
            case "image":
                return {
                    type: "input_image",
                    image_url: part.url ?? `data:${part.mimeType ?? "image/png"};base64,${part.data}`,
                };
            case "file":
                return {
                    type: "input_file",
                    filename: part.name ?? "document.pdf",
                    file_data: part.url ?? `data:${part.mimeType ?? "application/pdf"};base64,${part.data}`,
                };
            default:
                throw unsupportedPart(part);
        }
    });
}

/**
 * The `input` items of a request. When `previous` is set, the server already holds
 * everything up to `from`: only the **new** turns are sent, and assistant messages
 * are dropped (their content, tool calls and reasoning items are server-side).
 */
function responsesInput(messages: AgentMessage[], previous: boolean, from = 0): any[] {
    const out: any[] = [];
    for (const message of messages.slice(from)) {
        switch (message.role) {
            case "system":
            case "developer":
                out.push({ role: message.role, content: responsesContent(message.content) });
                break;
            case "user":
                out.push({
                    role: "user",
                    content: responsesContent(message.content),
                    ...(message.name ? { name: message.name } : {}),
                });
                break;
            case "assistant": {
                if (previous) break; // already stored server-side
                for (const item of message.providerItems ?? []) out.push(item);
                for (const block of message.thinking ?? []) out.push(block);
                if (typeof message.content === "string" && message.content) {
                    out.push({
                        type: "message",
                        role: "assistant",
                        content: [{ type: "output_text", text: message.content }],
                    });
                }
                for (const call of message.toolCalls ?? []) {
                    out.push({
                        type: "function_call",
                        call_id: call.id,
                        name: call.name,
                        arguments: call.argsText ?? JSON.stringify(call.args ?? {}),
                    });
                }
                break;
            }
            case "tool":
                out.push({
                    type: "function_call_output",
                    call_id: message.toolCallId,
                    output: toolText(message.content),
                });
                break;
        }
    }
    return out;
}

/** Flat function tools — the Responses shape (no nested `function`). */
function responsesToolSpecs(tools: AgentToolSpec[], strict = false): any[] {
    return tools.map((tool) => ({
        type: "function",
        name: tool.name,
        description: tool.description,
        parameters: strict ? strictSchema(tool.parameters) : tool.parameters,
        ...(strict ? { strict: true } : {}),
    }));
}

function responsesToolChoice(choice?: AgentToolChoice): any | undefined {
    if (!choice || choice === "auto") return undefined;
    if (choice === "none" || choice === "required") return choice;
    return { type: "function", name: choice.name };
}

function responsesAdapter(provider: AgentProvider, protocol: AgentProtocol): ModelAdapter {
    const baseUrl = resolveBaseUrl(provider, protocol);
    const url = `${baseUrl}/responses`;
    const options = provider.options ?? {};
    const stateful = options.store === true;

    const headers = (): Record<string, string> => ({
        "Content-Type": "application/json",
        Authorization: `Bearer ${resolveApiKey(provider, protocol)}`,
        ...(provider.headers ?? {}),
    });

    const stateOf = (req: ModelChatRequest): ResponsesState | undefined => {
        if (!stateful) return undefined;
        // The agent's durable state (memory) wins; the Map is the fallback for a
        // stateless run that still wants server-side continuity in this process
        if (req.responsesState) return req.responsesState;
        return req.stateKey ? responsesState.get(req.stateKey) : undefined;
    };

    const remember = (req: ModelChatRequest, response: any): ResponsesState | undefined => {
        if (!stateful || !response?.id) return undefined;
        const state = { responseId: String(response.id), sentCount: req.messages.length };
        if (req.stateKey) {
            responsesState.set(req.stateKey, state);
            if (responsesState.size > RESPONSES_STATE_MAX) {
                const oldest = responsesState.keys().next().value;
                if (oldest !== undefined) responsesState.delete(oldest);
            }
        }
        return state;
    };

    const body = (req: ModelChatRequest, stream: boolean): any => {
        const strict = req.strict === true;
        const state = stateOf(req);
        // With memory, the local history is longer than what the server already has:
        // send the slice. Without memory the run only holds its own new messages —
        // sending from 0 (assistant turns are dropped anyway) is what the server needs.
        const from = state && req.messages.length > state.sentCount ? state.sentCount : 0;
        const payload: any = {
            model: provider.model,
            input: responsesInput(req.messages, state !== undefined, from),
            max_output_tokens: req.maxTokens ?? options.maxTokens ?? DEFAULT_MAX_TOKENS,
            // Only `store: true` keeps the conversation server-side (and enables
            // `previous_response_id` on the next turn)
            store: stateful,
        };
        if (req.system) payload.instructions = req.system;
        if (state) payload.previous_response_id = state.responseId;

        const thinking = thinkingOf(req.thinking);
        if (thinking) payload.reasoning = { effort: thinking.effort, summary: "auto" };

        const tools: any[] = req.tools?.length ? responsesToolSpecs(req.tools, strict) : [];
        const capabilities = provider.capabilities;
        if (capabilities?.webSearch) {
            const allowed = typeof capabilities.webSearch === "object"
                ? capabilities.webSearch.allowedDomains
                : undefined;
            tools.push({
                type: "web_search",
                ...(allowed?.length ? { filters: { allowed_domains: allowed } } : {}),
            });
        }
        if (capabilities?.fileSearch) {
            tools.push({
                type: "file_search",
                vector_store_ids: capabilities.fileSearch.vectorStoreIds,
                ...(capabilities.fileSearch.maxResults ? { max_num_results: capabilities.fileSearch.maxResults } : {}),
            });
        }
        if (capabilities?.codeExecution) {
            tools.push({ type: "code_interpreter", container: { type: "auto" } });
        }
        if (tools.length) {
            payload.tools = tools;
            // `tool_choice` names a **function**; hosted tools are chosen by the model
            const choice = req.tools?.length ? responsesToolChoice(req.toolChoice) : undefined;
            if (choice !== undefined) payload.tool_choice = choice;
        }
        // Hosted-tool details are opt-in on the wire: without `include`, the response
        // carries the call but not what it found (no file passages, no source list)
        const include: string[] = [];
        if (capabilities?.fileSearch) include.push("file_search_call.results");
        if (capabilities?.webSearch) include.push("web_search_call.action.sources");
        if (include.length) payload.include = include;

        if (req.jsonSchema) {
            payload.text = {
                format: {
                    type: "json_schema",
                    name: req.jsonSchema.name,
                    ...(req.jsonSchema.description ? { description: req.jsonSchema.description } : {}),
                    schema: strict ? strictSchema(req.jsonSchema.schema) : req.jsonSchema.schema,
                    ...(strict ? { strict: true } : {}),
                },
            };
        } else if (req.json) {
            payload.text = { format: { type: "json_object" } };
        }

        const temperature = req.temperature ?? options.temperature;
        // A reasoning response owns the sampling: omit temperature when thinking is on
        if (temperature !== undefined && !thinking) payload.temperature = temperature;
        if (options.topP !== undefined && !thinking) payload.top_p = options.topP;
        if (stream) payload.stream = true;
        return payload;
    };

    const parse = (raw: any): ModelChatResponse => {
        const output = Array.isArray(raw?.output) ? raw.output : [];
        let text = "";
        const toolCalls: Array<{ id: string; name: string; argsText: string }> = [];
        const thinking: AgentThinkingBlock[] = [];
        const citations: AgentCitation[] = [];
        const artifacts: AgentArtifact[] = [];
        const providerItems: any[] = [];
        const hosted = { webSearch: 0, fileSearch: 0, codeExecution: 0 };

        const cite = (entry: any) => {
            if (entry?.type === "url_citation" && typeof entry.url === "string") {
                citations.push({
                    kind: "url",
                    url: entry.url,
                    ...(entry.title ? { title: entry.title } : {}),
                    ...(Number.isFinite(entry.start_index) ? { startIndex: entry.start_index } : {}),
                    ...(Number.isFinite(entry.end_index) ? { endIndex: entry.end_index } : {}),
                });
            }
            if (entry?.type === "file_citation" && typeof entry.file_id === "string") {
                citations.push({
                    kind: "file",
                    fileId: entry.file_id,
                    ...(entry.filename ? { filename: entry.filename } : {}),
                });
            }
        };

        for (const item of output) {
            switch (item?.type) {
                case "message":
                    for (const block of item.content ?? []) {
                        if (block?.type === "output_text" && typeof block.text === "string") text += block.text;
                        for (const annotation of block?.annotations ?? []) cite(annotation);
                    }
                    break;
                case "function_call":
                    toolCalls.push({
                        id: String(item.call_id ?? item.id ?? `call_${toolCalls.length}`),
                        name: String(item.name ?? "unknown"),
                        argsText: typeof item.arguments === "string"
                            ? item.arguments
                            : JSON.stringify(item.arguments ?? {}),
                    });
                    break;
                case "reasoning":
                    thinking.push(item);
                    providerItems.push(item);
                    break;
                case "web_search_call":
                    providerItems.push(item);
                    hosted.webSearch += 1;
                    for (const source of item.action?.sources ?? []) {
                        if (typeof source?.url === "string") {
                            citations.push({ kind: "url", url: source.url, ...(source.title ? { title: source.title } : {}) });
                        }
                    }
                    break;
                case "file_search_call":
                    providerItems.push(item);
                    hosted.fileSearch += 1;
                    for (const result of item.results ?? []) {
                        citations.push({
                            kind: "file",
                            ...(result.file_id ? { fileId: result.file_id } : {}),
                            ...(result.filename ? { filename: result.filename } : {}),
                            ...(Number.isFinite(result.score) ? { score: result.score } : {}),
                            ...(result.text ? { text: result.text } : {}),
                        });
                    }
                    break;
                case "code_interpreter_call":
                    providerItems.push(item);
                    hosted.codeExecution += 1;
                    for (const entry of item.outputs ?? []) {
                        if (entry?.type === "logs" && typeof entry.logs === "string") {
                            artifacts.push({ kind: "log", text: entry.logs });
                        } else if (entry?.type === "image") {
                            artifacts.push({
                                kind: "image",
                                ...(entry.file_id ? { fileId: entry.file_id } : {}),
                                ...(entry.url ? { url: entry.url } : {}),
                                mimeType: entry.mime_type ?? "image/png",
                            });
                        } else if (entry?.file_id) {
                            artifacts.push({
                                kind: "file",
                                fileId: entry.file_id,
                                ...(entry.mime_type ? { mimeType: entry.mime_type } : {}),
                            });
                        }
                    }
                    break;
                default:
                    // Any other hosted item is preserved for the next turn, not executed
                    if (item?.type) providerItems.push(item);
                    break;
            }
        }

        const status = raw?.status ?? "completed";
        const incomplete = raw?.incomplete_details?.reason;
        const finishReason = status === "failed"
            ? "error"
            : status === "incomplete"
                ? normalizeFinishReason(incomplete === "max_output_tokens" ? "length" : incomplete)
                : "stop";

        return {
            text,
            toolCalls,
            finishReason,
            usage: mapUsage(raw?.usage, protocol),
            ...(thinking.length ? { thinking } : {}),
            ...(providerItems.length ? { providerItems } : {}),
            ...(citations.length ? { citations } : {}),
            ...(artifacts.length ? { artifacts } : {}),
            ...(hosted.webSearch || hosted.fileSearch || hosted.codeExecution ? { hosted } : {}),
            raw,
        };
    };

    return {
        protocol,
        model: provider.model,

        async chat(req) {
            const response = await fetchWithRetry(url, {
                method: "POST",
                headers: headers(),
                body: JSON.stringify(body(req, false)),
                signal: req.signal,
            }, provider, protocol);

            if (!response.ok) {
                const text = await response.text().catch(() => "");
                throw new AppError(`Provider error (${response.status}): ${providerErrorMessage(text, response.status)}`, {
                    status: 502,
                    code: "AGENT_PROVIDER_ERROR",
                    reason: { provider: protocol, status: response.status },
                });
            }

            const raw = await response.json();
            const responseState = remember(req, raw);
            return { ...parse(raw), ...(responseState ? { responseState } : {}) };
        },

        async *chatStream(req) {
            const response = await fetchWithRetry(url, {
                method: "POST",
                headers: headers(),
                body: JSON.stringify(body(req, true)),
                signal: req.signal,
            }, provider, protocol);

            if (!response.ok || !response.body) {
                const text = await response.text().catch(() => "");
                throw new AppError(`Provider error (${response.status}): ${providerErrorMessage(text, response.status)}`, {
                    status: 502,
                    code: "AGENT_PROVIDER_ERROR",
                    reason: { provider: protocol, status: response.status },
                });
            }

            const tools = new Map<string, { index: number; id?: string; name?: string }>();
            const reasoning = new Map<string, AgentThinkingBlock>();

            for await (const data of sseData(response.body)) {
                if (data === "[DONE]") return;
                let payload: any;
                try {
                    payload = JSON.parse(data);
                } catch {
                    continue;
                }

                const type = payload?.type;
                if (type === "error" || (payload?.error && !type)) {
                    const error = streamError(payload, protocol);
                    if (error) throw error;
                }

                switch (type) {
                    case "response.created":
                        break;

                    case "response.output_text.delta":
                        if (typeof payload.delta === "string" && payload.delta) yield { type: "text", text: payload.delta };
                        break;

                    case "response.reasoning_summary_text.delta":
                    case "response.reasoning_text.delta":
                        if (typeof payload.delta === "string" && payload.delta) yield { type: "reasoning", text: payload.delta };
                        break;

                    case "response.output_item.added": {
                        const item = payload.item;
                        if (item?.type === "function_call") {
                            const index = Number(payload.output_index ?? 0);
                            const info = {
                                index,
                                id: String(item.call_id ?? item.id ?? `call_${index}`),
                                name: String(item.name ?? "unknown"),
                            };
                            tools.set(String(item.id ?? payload.item_id ?? index), info);
                            yield { type: "tool_call", index, id: info.id, name: info.name };
                        }
                        break;
                    }

                    case "response.function_call_arguments.delta": {
                        const key = String(payload.item_id ?? payload.output_index ?? 0);
                        const info = tools.get(key);
                        if (typeof payload.delta === "string" && payload.delta) {
                            yield { type: "tool_call", index: info?.index ?? Number(payload.output_index ?? 0), argsText: payload.delta };
                        }
                        break;
                    }

                    case "response.output_item.done": {
                        const item = payload.item;
                        if (item?.type === "reasoning") reasoning.set(String(item.id ?? payload.item_id ?? reasoning.size), item);
                        break;
                    }

                    case "response.completed":
                    case "response.incomplete": {
                        const raw = payload.response;
                        remember(req, raw);
                        // Hosted-tool results are only complete at the end: surface
                        // their citations/artifacts once, then the finish event
                        const parsed = parse(raw);
                        const responseState = remember(req, raw);
                        if (responseState) yield { type: "response_state", state: responseState };
                        for (const citation of parsed.citations ?? []) yield { type: "citation", citation };
                        for (const artifact of parsed.artifacts ?? []) yield { type: "artifact", artifact };
                        if (parsed.providerItems?.length) yield { type: "provider_items", items: parsed.providerItems };
                        if (parsed.hosted) yield { type: "hosted", hosted: parsed.hosted };
                        if (raw?.usage) yield { type: "usage", usage: mapUsage(raw.usage, protocol) };
                        const reason = raw?.incomplete_details?.reason;
                        yield {
                            type: "finish",
                            finishReason: type === "response.incomplete"
                                ? normalizeFinishReason(reason === "max_output_tokens" ? "length" : reason)
                                : "stop",
                        };
                        if (reasoning.size) yield { type: "thinking_blocks", blocks: [...reasoning.values()] };
                        return;
                    }

                    case "response.failed": {
                        const message = payload?.response?.error?.message ?? "The response failed";
                        throw new AppError(`Provider stream error: ${message}`, {
                            status: 502,
                            code: "AGENT_PROVIDER_ERROR",
                            reason: { provider: protocol },
                        });
                    }
                }
            }
        },
    };
}

function resolveProvider(provider: AgentProvider): ModelAdapter {
    if (!provider?.model) {
        throw new AppError("`provider.model` is required", { status: 500, code: "AGENT_PROVIDER_INVALID" });
    }
    const protocol = resolveProtocol(provider);
    if (protocol === "anthropic") return anthropicAdapter(provider, protocol);
    if (protocol === "openai-responses") return responsesAdapter(provider, protocol);
    return openaiAdapter(provider, protocol);
}

export {
    EMPTY_USAGE,
    DEFAULT_MAX_TOKENS,
    resolveProtocol,
    /** @deprecated Renamed to `resolveProtocol`. */
    resolveCompatible,
    resolveApiKey,
    resolveBaseUrl,
    resolveProvider,
    assertCapabilities,
    openaiContent,
    openaiMessages,
    anthropicContent,
    anthropicMessages,
    openaiToolSpecs,
    anthropicToolSpecs,
    normalizeFinishReason,
    mapUsage,
    resetResponsesState,
    sseData,
};
