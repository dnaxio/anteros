import type Joi from "joi";
import type { z } from "zod";
import type { useRest } from "../database/rest";
import type { fn } from "../lib/error";
import type { jwt } from "../utils/func";
import type { Agent } from "../lib/agent";

/**
 * Wire protocol spoken by a model provider.
 *
 * `'openai'` (the default) also covers every OpenAI-compatible gateway
 * (Groq, Mistral, OpenRouter, Ollama, LM Studio, vLLM…) — only `baseUrl` changes.
 */
export type AgentProtocol = "openai" | "openai-responses" | "anthropic";

/**
 * @deprecated Renamed to `AgentProtocol` — the field was named after a property
 * of the remote endpoint, when what it really selects is the shape of the
 * request and response on the wire.
 */
export type AgentCompatible = AgentProtocol;

/**
 * Model provider — **where** the agent's reasoning comes from: the model, the
 * credentials, the endpoint, and how it is called.
 *
 * ```ts
 * provider: { model: 'gpt-4o-mini', apiKey: 'sk-…' }                       // OpenAI
 * provider: { model: 'claude-sonnet-4-5', apiKey: 'sk-ant-…', protocol: 'anthropic' }
 * provider: { model: 'llama3.1', protocol: 'openai', baseUrl: 'http://localhost:11434/v1' }
 * ```
 *
 * The key falls back to the environment when omitted:
 * `ANTEROS_AI_API_KEY`, then `OPENAI_API_KEY` / `ANTHROPIC_API_KEY` according to
 * `protocol`. It is therefore never required in the source.
 */
/** Hosted tools the provider runs for the agent (`openai-responses`). */
export type AgentWebSearchCapability = boolean | { allowedDomains?: string[] };

export type AgentFileSearchCapability = {
    /** Vector stores the provider searches (created with the provider's API). */
    vectorStoreIds: string[];
    /** Passages returned per query (provider default when omitted). */
    maxResults?: number;
};

export type AgentCapabilities = {
    /** Provider-run web search, with citations. */
    webSearch?: AgentWebSearchCapability;
    /** Provider-run retrieval over vector stores. */
    fileSearch?: AgentFileSearchCapability;
    /** Provider-run code execution (a sandbox owned by the provider). */
    codeExecution?: boolean | {
        /** Store downloaded artifacts in this **file collection** (needs `rest`). */
        collection?: string;
        /** Cap on one downloaded artifact, in bytes (default 20 MB). */
        maxBytes?: number;
        /**
         * Allow an artifact URL that resolves to a private address (loopback, LAN,
         * link-local, cloud metadata). Default `false`: downloads are HTTPS-only,
         * DNS-checked, and every redirect is re-validated — a compromised provider
         * cannot turn the server into an SSRF proxy. Turn it on only for a local or
         * self-hosted provider you control.
         */
        allowPrivateUrl?: boolean;
    };
};

/** One source a hosted tool cited — a URL or a file passage. */
export type AgentCitation = {
    kind: "url" | "file";
    url?: string;
    title?: string;
    fileId?: string;
    filename?: string;
    score?: number;
    text?: string;
    startIndex?: number;
    endIndex?: number;
};

/** What a hosted code execution produced — logs, or a file the provider holds. */
export type AgentArtifact = {
    kind: "log" | "image" | "file";
    text?: string;
    fileId?: string;
    mimeType?: string;
    url?: string;
    /** Set once the artifact was copied into a file collection. */
    stored?: { id: string; filename?: string; url?: string };
};

export type AgentProvider = {
    /** Model id sent to the API (e.g. `gpt-4o-mini`, `claude-sonnet-4-5`). */
    model: string;
    /** API key — falls back to the environment (see above). */
    apiKey?: string;
    /**
     * Wire protocol of the endpoint (default `'openai'`). `'openai'` is the
     * Chat Completions API — the one every OpenAI-compatible gateway
     * (Groq, Mistral, Ollama…) speaks too — `'anthropic'` is the Messages API, and
     * `'openai-responses'` the Responses API (server-side state, reasoning items,
     * hosted tools; OpenAI/Azure only).
     */
    protocol?: AgentProtocol;
    /**
     * @deprecated Alias of `protocol`, kept so a definition written before the
     * rename keeps working. `protocol` wins when both are set.
     */
    compatible?: AgentProtocol;
    /** API root override — default `https://api.openai.com/v1` or `https://api.anthropic.com`. */
    baseUrl?: string;
    /** Extra headers sent with every request. */
    headers?: Record<string, string>;
    /** Sampling and transport — `{ temperature, maxTokens, topP, timeout, retries }`. */
    options?: AgentOptions;
    /**
     * **Hosted tools** the provider runs itself — web search, file search, code
     * execution. Supported by `protocol: 'openai-responses'`; another protocol
     * refuses the run with `AGENT_CAPABILITY_UNSUPPORTED` rather than ignoring it.
     */
    capabilities?: AgentCapabilities;
    /**
     * Tried **in order** when the primary fails for a reason another endpoint may not
     * have: `429`, `5xx`, a network error or a timeout. `options` are merged over the
     * primary's, so a fallback only states what differs.
     */
    fallbacks?: AgentFallback[];
    /**
     * USD per **million** tokens — turns `usage` into `usage.cost`. A fallback may
     * price differently: the model that answered is the one billed.
     */
    pricing?: AgentPricing;
};

/** One step of `provider.fallbacks` — what may differ from the primary. */
export type AgentFallback = {
    model: string;
    apiKey?: string;
    protocol?: AgentProtocol;
    baseUrl?: string;
    headers?: Record<string, string>;
    options?: AgentOptions;
    pricing?: AgentPricing;
};

/** Cost of a model, per million tokens (USD). */
export type AgentPricing = {
    /** USD per million **input** tokens. */
    input: number;
    /** USD per million **output** tokens. */
    output: number;
};

/**
 * A guardrail — a check that can **stop** a run. `check` throws to block; the
 * thrown message is what the caller reads.
 */
export type AgentGuardrail = {
    /** Named in the error, so a failing check is identifiable. */
    name: string;
    /**
     * Throws to block; may also **return a string** to replace the value — a
     * masking guardrail (PII `action: 'mask'`) hands the rewritten text back to the
     * runtime, which uses it in place of the original.
     */
    check: (value: string, ctx: AgentGuardrailContext) => string | void | Promise<string | void>;
};

/** Where a guardrail runs. The lists are additive: declaration first, then the call. */
export type AgentGuardrails = {
    /** Before the first model call — the caller's prompt (the last user turn). */
    input?: AgentGuardrail[];
    /** Before the answer is returned or stored — what the model produced. */
    output?: AgentGuardrail[];
    /**
     * After a tool **succeeded**, on its serialized result, before the model sees
     * it (a tool result can carry what the prompt may not).
     *
     * A check that throws blocks **that result**, not the run: the model reads
     * `Error [AGENT_GUARDRAIL_BLOCKED]: …` and goes on. A failed tool result is
     * never checked.
     */
    tool?: AgentGuardrail[];
};

export type AgentGuardrailContext = {
    agent: Agent;
    tenant?: string;
    thread?: string;
    resource?: string;
    signal: AbortSignal;
    /** Set when the check runs on a **tool result** — the tool's name. */
    tool?: string;
    /** Set when the check runs on a tool result — the call it answers. */
    toolCallId?: string;
};

/**
 * How the provider is called — declared under `provider.options`, overridable
 * per call (`{ provider: { options: { … } } }`, merged).
 *
 * ```ts
 * provider: { model: 'gpt-4o-mini', options: { temperature: 0.2, maxTokens: 1000 } }
 * ```
 */
export type AgentOptions = {
    /** Sampling temperature. */
    temperature?: number;
    /** Max tokens generated per model call (default 4096). */
    maxTokens?: number;
    /** Nucleus sampling. */
    topP?: number;
    /** Request timeout in ms (default 120000). */
    timeout?: number;
    /** Retries on network errors, 429 and 5xx (default 2). */
    retries?: number;
    /**
     * Client-side rate limit for this provider origin, in **requests per minute**
     * (`{ rpm, burst }` for a custom burst; default `max(1, ceil(rpm / 6))`).
     * A token bucket spaces the calls before they reach the provider; unset = no
     * local bucket. The provider's `Retry-After` is honoured on 429/503 either way.
     */
    rateLimit?: number | { rpm?: number; burst?: number };
    /**
     * Mark the stable prefix of the prompt for the provider's **prompt cache**
     * (default `false`). Anthropic only: a `cache_control` breakpoint is set on the
     * system prompt (instructions + skills + working memory) and on the last tool,
     * so the instructions are billed once instead of on every run.
     *
     * Ignored by an OpenAI-compatible gateway, which caches on its own.
     */
    cache?: boolean;
    /**
     * Keep the conversation **server-side** with the Responses API (default `false`).
     * Only `'openai-responses'`: when `true` and a `thread` is set, the adapter keeps
     * `previous_response_id` per thread (in process) and sends only the new turns.
     */
    store?: boolean;
    /**
     * USD **per call** of a provider-hosted tool — added to `usage.cost` and
     * reported in `usage.hosted`. No default: hosted pricing changes by provider.
     */
    hostedPricing?: { webSearch?: number; fileSearch?: number; codeExecution?: number };
    /**
     * Ask the provider for **strict** schemas (default `false`). On OpenAI-compatible
     * gateways the decoder is constrained: every property is `required`, an object
     * closes its shape (`additionalProperties: false`), and an optional property
     * becomes nullable. A gateway that refuses `strict` is retried once without it.
     * Anthropic has no equivalent — the schema stays advisory.
     */
    strict?: boolean;
};

/** Text part of a multimodal message. */
export type AgentTextPart = { type: "text"; text: string };
/**
 * An image — by **URL** or as **base64**.
 *
 * `url` is an `https://…` (the provider fetches it) or a `data:` URL; `data` is
 * the raw base64 (no `data:` prefix), the form an upload or a `File` produces.
 * One of the two is required.
 */
export type AgentImagePart = { type: "image"; url?: string; data?: string; mimeType?: string };
/**
 * A document — a PDF today — by **URL** or as **base64** (`data` is raw base64).
 *
 * Native input where the model supports it; a text extraction happens upstream
 * for everything else. A **remote file URL is downloaded and inlined** before the
 * call (OpenAI-compatible endpoints only accept base64), with the same 10 MB cap
 * as an attachment.
 */
export type AgentFilePart = {
    type: "file";
    /** Name shown to the model — the extension is part of what it reads. */
    name?: string;
    url?: string;
    data?: string;
    mimeType?: string;
};

/**
 * A tool call, expressed as a **content part** — the spelling other LLM
 * libraries use. `normalizeMessages()` hoists it onto the assistant message's
 * `toolCalls`, so a conversation coming from anywhere lands on the same shape.
 */
export type AgentToolCallPart = {
    type: "tool-call";
    id: string;
    name: string;
    /** Parsed arguments — `args` / `argsText` are the historical spellings. */
    arguments?: unknown;
    args?: Record<string, any>;
    argsText?: string;
};

/**
 * A tool result, expressed as a content part. Accepted on a `tool` message — or
 * on a `user` message, which is how a whole tool round is replayed without
 * leaving the `user` role. It is hoisted to a `tool` message.
 */
export type AgentToolResultPart = {
    type: "tool-result";
    /** Id of the `tool-call` this answers. */
    id: string;
    name?: string;
    /** The tool's return value — serialized for the model if it is not a string. */
    result?: unknown;
    /** Set instead of `result` when the tool failed. */
    error?: string;
};

/** What a model actually receives — the media an attachment resolves to. */
export type AgentMediaPart = AgentTextPart | AgentImagePart | AgentFilePart;

/**
 * What a caller may put in a message's `content` — the media **and** the tool
 * parts, so a conversation built by another library is accepted as-is.
 */
export type AgentContentPart = AgentMediaPart | AgentToolCallPart | AgentToolResultPart;

/**
 * What a caller can attach to a run — resolved to content parts before the model
 * sees them (see `lib/attachment.ts`).
 *
 * - **server-side**: a **path** (`'./invoices/2026-01.pdf'`), relative to `filesBaseDir`
 * - **front-end / SDK**: a `File`/`Blob`, raw bytes, or `{ name, data }` in base64
 */
export type AgentAttachment =
    | string
    | Uint8Array
    | Blob
    | {
        /** File name — its extension decides how it is read. */
        name?: string;
        /** MIME type, when the name is not enough. */
        mimeType?: string;
        /** The payload: base64 (default) or UTF-8 text with `encoding: 'utf8'`. */
        data: string | Uint8Array;
        encoding?: "base64" | "utf8";
    };

export type AgentUserMessage = { role: "user"; content: string | AgentMediaPart[]; name?: string };
/**
 * A system message. `developer` is the role OpenAI-compatible endpoints use for
 * an instruction that outranks a user turn — Anthropic has no such role, so it is
 * folded into the system prompt there.
 */
export type AgentSystemMessage = { role: "system" | "developer"; content: string; name?: string };
export type AgentAssistantMessage = {
    role: "assistant";
    content: string | null;
    /** Set when the model asked to call tools (echoed back on the next turn). */
    toolCalls?: AgentToolCall[];
    /**
     * The model's reasoning blocks, kept **raw** — Anthropic requires the original
     * signed blocks to be echoed back when a tool round continues a thinking turn.
     */
    thinking?: AgentThinkingBlock[];
    /**
     * Hosted-tool items (`web_search_call`, `file_search_call`, …), kept **raw** and
     * echoed back when the provider does not store the conversation (`store: false`).
     */
    providerItems?: any[];
    name?: string;
};

/** A reasoning block, exactly as the provider returned it (signature included). */
export type AgentThinkingBlock = Record<string, any>;

/**
 * Extended thinking — off by default.
 *
 * ```ts
 * await agent.generate('Prove that …', { thinking: 'high' });
 * ```
 *
 * Mapped per protocol: Anthropic gets a real **thinking budget**, an
 * OpenAI-compatible endpoint gets a `reasoning_effort` (the two knobs are not the
 * same thing — a budget is a number, an effort is a level). On OpenAI-compatible
 * gateways only the reasoning models honour it.
 */
export type AgentThinking =
    /** `true` → the provider's default: `'medium'` effort / a 4 096-token budget. */
    | boolean
    /** Pure level — the budget becomes 2 048 / 4 096 / 8 192 tokens. */
    | "low"
    | "medium"
    | "high"
    /** Explicit Anthropic budget (OpenAI-compatible receives `'medium'`, the closest level). */
    | { budgetTokens: number };

/**
 * How the model may use the tools it is given, per protocol.
 *
 * - `'auto'` (default) — every tool is sent, the model decides
 * - `'none'` — the tools are sent but the model must answer directly
 * - `'required'` — it must call a tool (Anthropic: `tool_choice: any`)
 * - `{ name }` — it must call that one
 *
 * The framework never picks a tool itself: what reaches the model is decided by
 * the tools of the run (see `tools`), and by this alone.
 */
export type AgentToolChoice = "auto" | "none" | "required" | { name: string };

export type AgentToolMessage = {
    role: "tool";
    /** Id of the `tool_use` / `tool_call` this message answers. */
    toolCallId: string;
    name: string;
    /**
     * What the model reads. Text is the default; a tool may also return **media**
     * (`{ content: [{ type: 'image', … }] }`) — Anthropic receives the image as a
     * `tool_result` block, OpenAI only text plus a marker (its tool message is
     * text-only), and the stored thread keeps a marker, never the base64.
     */
    content: string | AgentMediaPart[];
    isError?: boolean;
};

/** A single conversation message — the model-agnostic shape used everywhere. */
export type AgentMessage = AgentUserMessage | AgentSystemMessage | AgentAssistantMessage | AgentToolMessage;

/**
 * What a caller may **pass**: the canonical messages, plus the unified content
 * parts (`image` / `file` by URL or base64, `tool-call` / `tool-result`) another
 * LLM library uses. `normalizeMessages()` folds them onto the canonical shape —
 * a `tool-call` part becomes `toolCalls`, a `tool-result` part becomes a `tool`
 * message, a `system`/`developer` message may carry a part array.
 */
export type AgentMessageInput =
    | { role: "system" | "developer"; content: string | AgentContentPart[]; name?: string }
    | { role: "user"; content: string | AgentContentPart[]; name?: string }
    | {
        role: "assistant";
        content?: string | AgentContentPart[] | null;
        toolCalls?: AgentToolCall[];
        thinking?: AgentThinkingBlock[];
        name?: string;
    }
    | {
        role: "tool";
        content: string | AgentContentPart[];
        toolCallId?: string;
        name?: string;
        isError?: boolean;
    };

/** What `generate()` / `stream()` accept as input. */
export type AgentInput = string | AgentMessageInput | AgentMessageInput[];

/** A tool call requested by the model. */
export type AgentToolCall = {
    id: string;
    name: string;
    /** Parsed arguments (`{}` when the model produced invalid JSON). */
    args: Record<string, any>;
    /** Raw JSON string as returned by the model. */
    argsText?: string;
};

/** The outcome of executing one tool call. */
export type AgentToolResultEntry = {
    id: string;
    name: string;
    args: Record<string, any>;
    result?: any;
    /** Set when the tool threw, was unknown, or its arguments were invalid. */
    error?: string;
    /**
     * Stable code of that failure — `AGENT_TOOL_FAILED`, `AGENT_TOOL_TIMEOUT`,
     * `AGENT_TOOL_ARGS_INVALID`, `AGENT_TOOL_UNKNOWN`, or the `AppError` code the
     * tool threw. The model reads it as `Error [CODE]: message`, so it can branch.
     */
    errorCode?: string;
    durationMs: number;
    /**
     * The caller approved the call with **different arguments** (`AgentApprovalDecision`)
     * — `args` is what the tool received. The original arguments are in the
     * conversation (`toolCalls`), so a modified decision is traceable both ways.
     */
    argsModified?: boolean;
};

/** Normalized finish reason (`'max_steps'` is added by the agent itself). */
export type AgentFinishReason = "stop" | "tool_use" | "length" | "content_filter" | "aborted" | "error" | "max_steps" | "budget" | "approval_required" | "question_required";

export type AgentUsage = {
    inputTokens: number;
    outputTokens: number;
    totalTokens: number;
    /** How many model calls the run needed (1 + one per tool round). */
    requests: number;
    /** USD, when the provider declares `pricing` (delegated runs included). */
    cost?: number;
    /** Calls made to a provider-hosted tool, and what they were priced at. */
    hosted?: { webSearch: number; fileSearch: number; codeExecution: number; cost?: number };
};

/** One model call of a run, with the tools it asked for. */
export type AgentStep = {
    step: number;
    text: string;
    /** The model's reasoning for this step, when extended thinking is on. */
    reasoning?: string;
    /** Ids of the tools sent for this step — every tool the run allowed. */
    tools?: string[];
    toolCalls: AgentToolCall[];
    toolResults: AgentToolResultEntry[];
    finishReason: string;
};

/** Execution context handed to a tool. */
export type AgentToolContext = {
    rest?: InstanceType<typeof useRest>;
    /** The agent currently running. */
    agent: Agent;
    /** Tenant of the agent (`_tenant_`), when loaded from a tenant folder. */
    tenant?: string;
    toolCallId: string;
    step: number;
    signal?: AbortSignal;
    /** Throw an `AppError` with a stable code. */
    error: typeof fn.error;
};

/**
 * A tool an agent can call.
 *
 * ```ts
 * tools: {
 *   forecast: {
 *     id: 'forecast',
 *     description: 'Current weather for a city',
 *     inputSchema: v.object({ city: v.string().required() }),
 *     execute: async ({ city }, { rest }) => ({ city, celsius: 21 }),
 *   },
 * }
 * ```
 *
 * An MCP tool (`define.McpTool`) is accepted as-is: its `exec` is adapted and
 * its `{ content: [...] }` result is flattened to text. It carries the protocol's
 * `name` instead of an `id` — the resolved tool name is `id ?? name`.
 */
export type AgentTool = {
    _isTool_?: boolean;
    _isMcpTool_?: boolean;
    _tenant_?: string;
    /**
     * Tool id — **required**, and the name the model calls. When a tool is declared
     * in a record (`tools: { forecast }`), the key must be that same id.
     */
    id?: string;
    /** MCP tools carry a `name`; agents resolve `id ?? name`. */
    name?: string;
    /** Shown to the model — say what it does and when to use it. */
    description?: string;
    enabled?: boolean;
    /**
     * The tool only **reads** — it may run concurrently with the other read-only
     * tools of the same step, even when `parallelTools` is off. A tool that writes
     * stays sequential: two writes must not interleave.
     */
    readOnly?: boolean;
    /** Arguments schema: Joi, zod or a plain JSON Schema (defaults to an open object). */
    inputSchema?: Joi.Schema | any;
    /** Handler. The returned value is serialized back to the model. */
    execute?: (input: any, ctx: AgentToolContext) => any | Promise<any>;
    /** MCP-compatible handler (`define.McpTool`) — adapted automatically. */
    exec?: (ctx: any) => any | Promise<any>;
    /**
     * Give up on this tool after N ms (default: the agent's `toolTimeoutMs`). The
     * model is told it timed out and the run continues — an outbound call is the one
     * thing the framework cannot bound for you.
     */
    timeoutMs?: number;
    /**
     * Ask the caller before running this tool (a payment, a delete, an email).
     *
     * The run **pauses** with `finishReason: 'approval_required'` and
     * `result.pendingApprovals`; the caller resumes with
     * `{ resume: { messages: result.messages, decisions } }`. Nothing is executed
     * before a decision, and a refusal is reported to the model as a tool error.
     */
    approval?: boolean;
};

/**
 * What a tool must carry to be **declared** — `define.Tool` enforces the `id`
 * **and** the `description`: a tool the model cannot understand is a tool it cannot
 * choose, so both are required at the type level.
 *
 * `TInput` is the handler's input. It is **inferred** from a zod schema
 * (`z.output`); Joi has no type inference, so give it explicitly:
 *
 * ```ts
 * define.Tool({ inputSchema: z.object({ city: z.string() }), execute: ({ city }) => … });
 * define.Tool<{ city: string }>({ inputSchema: v.object({ city: … }), execute: ({ city }) => … });
 * ```
 */
export type AgentToolDefinition<TInput = any> = Omit<AgentTool, "inputSchema" | "execute"> & {
    id: string;
    description: string;
    /** Joi (`v`), zod, or a plain JSON Schema. */
    inputSchema?: Joi.Schema | z.ZodType | any;
    execute?: (input: TInput, ctx: AgentToolContext) => any | Promise<any>;
};

export type AgentTools = Record<string, AgentTool> | AgentTool[];

/**
 * Conversation store. The agent reads the thread before a run and writes the
 * whole updated conversation after it.
 *
 * The optional `ctx` carries what a store may need — the client to write with
 * (`rest`), the tenant, the agent and the caller identity. A store that ignores
 * it (a plain `Map`) stays valid.
 */
export type AgentMemory = {
    get(threadId: string, ctx?: AgentMemoryContext): Promise<AgentMessage[]> | AgentMessage[];
    save(threadId: string, messages: AgentMessage[], ctx?: AgentMemoryContext): Promise<void> | void;
    clear(threadId: string, ctx?: AgentMemoryContext): Promise<void> | void;
    /** Optional — a caller's threads, most recent first (a chat UI needs it). */
    list?(ctx?: AgentMemoryContext & { limit?: number }): Promise<AgentThread[]> | AgentThread[];
    /**
     * Optional — the agent's **working memory**: one durable value per scope key
     * (a profile, a scratchpad). A store that omits it makes `workingMemory`
     * inert — the agent simply has no scratchpad.
     */
    getState?(key: string, ctx?: AgentMemoryContext): Promise<AgentMemoryState | undefined> | AgentMemoryState | undefined;
    setState?(key: string, value: AgentMemoryState, ctx?: AgentMemoryContext): Promise<void> | void;
    /** Optional — forget a scratchpad. */
    clearState?(key: string, ctx?: AgentMemoryContext): Promise<void> | void;
    /**
     * Optional — the **MongoDB collections** the store writes to. The agent loader
     * publishes them so the replication engine copies them like a declared
     * collection (a store outside MongoDB returns nothing).
     */
    collections?(): string[];
};

/** One durable value of the working memory — a markdown block, or a JSON object. */
export type AgentMemoryState = {
    value: any;
    updatedAt?: Date;
};

/**
 * Options of `agents.memory.duckdb()` — a DuckDB table, local or on a Quack server.
 *
 * The store owns two tables: `table` (one row per thread: `id`, `resource_id`,
 * `data` JSON, `updated_at`) and `<table>__state` (the working memory). They are
 * created on first use, so a local file can be empty when the agent boots.
 */
export type DuckdbAgentMemoryOptions = AgentMemoryOptions & {
    /** Table holding the threads (a plain identifier — created if missing). */
    table: string;
    /** A Quack server (`quack:host:port`), or a local `.duckdb` file path. */
    url?: string;
    /** Alias of `url` for a local file (`dbPath`). */
    dbPath?: string;
    /** Shared secret of the Quack server (`DUCKDB_QUACK_TOKEN` is read by the client). */
    token?: string;
    /**
     * Retention — a duration (`'30d'`). Rows older than the window are deleted
     * **on write**, at most once an hour (no background timer).
     */
    ttl?: string | false;
};

/**
 * A memory processor — the extension point of a store, at the two moments a
 * memory matters:
 *
 * - `load` — after the thread, the injected turns and the input are assembled,
 *   **before** the model sees them. Rewrite them (redact, translate, drop a
 *   branch, inject what your own search found — see the Semantic recall section
 *   of the Memory page), or return nothing to leave them as they are.
 * - `save` — before the conversation is persisted. Rewrite it, or **throw** to
 *   keep it out of the store entirely (a guardrail): the run still returns its
 *   answer, only the write is skipped.
 *
 * Processors run in declaration order, and a returned array replaces the
 * messages for the next one.
 */
export type AgentMemoryProcessor = {
    /** A label for the logs — optional. */
    id?: string;
    load?: (
        messages: AgentMessage[],
        ctx: AgentMemoryContext,
    ) => AgentMessage[] | void | Promise<AgentMessage[] | void>;
    save?: (
        messages: AgentMessage[],
        ctx: AgentMemoryContext,
    ) => AgentMessage[] | void | Promise<AgentMessage[] | void>;
};

/** One hit returned by the vector search of a semantic-recall processor. */
export type AgentRecallHit = {
    /** Stable id of the indexed message — the one `upsert` stored. */
    id?: string;
    /** The text to put back in the prompt (the store may expand `messageRange`). */
    text: string;
    role?: string;
    thread?: string;
    resourceId?: string;
    score?: number;
};

/** One message handed to the vector store by the recall processor. */
export type AgentRecallRecord = {
    id: string;
    text: string;
    vector: number[];
    thread?: string;
    resourceId?: string;
    role?: string;
};

/** What a recall processor asks the vector store — Mastra's `semanticRecall` options. */
export type AgentRecallQuery = {
    /** Number of similar messages to retrieve. */
    topK: number;
    /** Surrounding messages the store should include with each hit. */
    messageRange: number;
    /** Search the current thread only, or every thread of the caller. */
    scope: "thread" | "resource";
    /** Metadata criteria, applied by the store when it supports them. */
    filter?: Record<string, unknown>;
    /** The run's thread (scoping the search). */
    thread?: string;
    /** The run's caller (namespacing the search). */
    resourceId?: string;
};

/**
 * Options of `agents.memory.semanticRecall()` — the framework's processor-shaped
 * projection of Mastra's `semanticRecall`.
 *
 * Mapping: Mastra's `embedder` → `embed`, `vector.search` → `search`,
 * `vector.upsert` → `upsert`, and `options.semanticRecall` → `topK`,
 * `messageRange`, `scope`, `filter`.
 */
export type AgentSemanticRecallOptions = {
    /**
     * Embed texts. `kind` separates the two sides of an asymmetric model:
     * `'query'` for the current question, `'passage'` for indexed messages
     * (E5 wants `query:` / `passage:` prefixes).
     */
    embed: (texts: string[], kind: "query" | "passage") => Promise<number[][]> | number[][];
    /**
     * Vector search — return `[]` when nothing is close enough. `ctx` is the run
     * context: a Mongo-backed store reaches the tenant database through `ctx.rest`.
     */
    search: (vector: number[], query: AgentRecallQuery, ctx: AgentMemoryContext) => Promise<AgentRecallHit[]> | AgentRecallHit[];
    /**
     * Index messages. Optional: without it the processor only **recalls** from an
     * index you fill elsewhere (a job, `remember()`, another writer). Should be
     * idempotent — the same `id` may be written again after a restart. `ctx` is
     * the run context, with the same `rest` as `search`.
     */
    upsert?: (records: AgentRecallRecord[], ctx: AgentMemoryContext) => Promise<void> | void;
    /** Similar messages retrieved (default `3`). */
    topK?: number;
    /** Messages around each hit, left to the store (default `2`). */
    messageRange?: number;
    /** `'thread'` (default) or `'resource'` — the caller's other conversations. */
    scope?: "thread" | "resource";
    /** Metadata filter forwarded to the store. */
    filter?: Record<string, unknown>;
    /** How the hits are rendered into the injected system message. */
    format?: (hits: AgentRecallHit[]) => string;
};

/** What a memory store knows about the run asking for a thread. */
export type AgentMemoryContext = {
    agentId?: string;
    tenant?: string;
    /** The run's client — a Mongo-backed store reads and writes through it. */
    rest?: InstanceType<typeof useRest>;
    /**
     * Opaque caller identity. **Namespaces** the threads of a caller
     * (`threadId` becomes `resourceId:threadId`) — it is **not** an authorization
     * boundary: gate `history` / `clear` with `api.access`.
     */
    resourceId?: string;
    /** Memory thread of the run — what a processor keys a per-thread cache on. */
    thread?: string;
    /**
     * The store of the agent running — so a processor can read and write the
     * scratchpad state of a thread (see `agents.memory.summarize`). Exposed on the
     * **run** context only.
     */
    memory?: AgentMemory;
};

/** A thread as listed by a memory store (`agents.memory.Mongo().list()`). */
export type AgentThread = {
    threadId: string;
    resourceId?: string;
    /** Derived from the first user message, at creation. */
    title?: string;
    /** Number of stored messages. */
    messages: number;
    createdAt?: Date;
    updatedAt: Date;
};

/** Shared options of the built-in stores (`agents.memory.InMemory` / `.Mongo`). */
export type AgentMemoryOptions = {
    /**
     * Messages kept per thread (default 100). On every save the oldest are
     * dropped: a conversation must not grow until it blows the context window.
     */
    maxMessages?: number;
    /** Namespace each thread under its `resourceId` (default `true`). */
    scoped?: boolean;
};

/**
 * Options of `agents.memory.custom()` — your own storage behind the `AgentMemory`
 * contract, with the framework's scoping (`scoped`) and message cap
 * (`maxMessages`) applied for you.
 *
 * A handler receives the **resolved key**: `resourceId:threadId` when `scoped`
 * (default) and a caller identity is present, the bare thread id otherwise. The
 * caller's context (`thread`, `resourceId`, `agentId`, `tenant`, `rest`) travels
 * as the second argument, so a handler can key on whatever it needs.
 */
export type CustomAgentMemoryOptions = AgentMemoryOptions & {
    /** A label for logs and error messages (default `'custom'`). */
    name?: string;
    /** Read a thread — `[]` when it does not exist. */
    get: (key: string, ctx: AgentMemoryContext) => Promise<AgentMessage[]> | AgentMessage[];
    /** Persist a thread — `messages` is already capped to `maxMessages`. */
    save: (key: string, messages: AgentMessage[], ctx: AgentMemoryContext) => Promise<void> | void;
    /** Forget a thread. */
    clear: (key: string, ctx: AgentMemoryContext) => Promise<void> | void;
    /** The caller's threads, most recent first (needed by a chat UI). */
    list?: (ctx: AgentMemoryContext & { limit?: number }) => Promise<AgentThread[]> | AgentThread[];
    /** Working memory — one durable value per scope key. */
    getState?: (key: string, ctx: AgentMemoryContext) => Promise<AgentMemoryState | undefined> | AgentMemoryState | undefined;
    setState?: (key: string, value: AgentMemoryState, ctx: AgentMemoryContext) => Promise<void> | void;
    /** Forget a scratchpad. */
    clearState?: (key: string, ctx: AgentMemoryContext) => Promise<void> | void;
    /** Storage collections to replicate (Mongo-backed stores only). */
    collections?: () => string[];
};

/**
 * The agent's **working memory** — a durable scratchpad it keeps up to date
 * (a user profile, the state of a task):
 *
 * ```ts
 * define.Agent({
 *   memory: new agents.memory.Mongo({ collection: 'support_threads' }),
 *   workingMemory: {
 *     template: '# Profile\n- Name:\n- Timezone:\n- Preferences:',
 *   },
 * })
 * ```
 *
 * It is injected into the system prompt, and the model updates it through an
 * auto-generated `updateWorkingMemory` tool. A **`template`** is free text the
 * model replaces on each update; a **`schema`** is a validated JSON object that is
 * **deep merged** (`null` removes a field, an array replaces an array). One of the
 * two, not both.
 */
export type AgentWorkingMemory = {
    /** The markdown block the model fills in (replace semantics). */
    template?: string;
    /** Or a schema (Joi, zod, plain JSON Schema) — the update is a **partial** merge. */
    schema?: Joi.Schema | any;
    /**
     * `'resource'` (default) — one scratchpad per caller, shared by all their
     * threads (what a profile wants). `'thread'` — one per conversation.
     */
    scope?: "resource" | "thread";
    /** Expose the update tool to the model (default `true`; `false` for a read-only prompt). */
    tool?: boolean;
};

/** Options of `agents.memory.Mongo()`. */
export type MongoAgentMemoryOptions = AgentMemoryOptions & {
    /**
     * **Required** — the collection holding the threads, in the tenant database.
     * The tenant names it (`_memories_`, `support_threads`…); the store never
     * invents one, and the replication engine copies whatever you choose.
     */
    collection: string;
    /**
     * Opt-in retention on `updatedAt` (MongoDB TTL) — a duration string like
     * `'180d'` or `'24h'`. `false` → explicitly disabled (drops the TTL index),
     * omitted → threads are kept forever. Same vocabulary as the audit and
     * workflow retention.
     */
    ttl?: string | false;
};

/**
 * The subset of a Redis client the store uses — `ioredis` satisfies it.
 * Structural on purpose: a test (or another driver) only has to implement these.
 */
export type RedisClientLike = {
    get(key: string): Promise<string | null>;
    set(key: string, value: string, ...args: any[]): Promise<any>;
    del(...keys: string[]): Promise<any>;
    mget(...keys: string[]): Promise<Array<string | null>>;
    expire(key: string, seconds: number): Promise<any>;
    zadd(key: string, score: number, member: string): Promise<any>;
    zrevrange(key: string, start: number, stop: number): Promise<string[]>;
    zrem(key: string, ...members: string[]): Promise<any>;
};

/** Options of `agents.memory.Redis()`. */
export type RedisAgentMemoryOptions = AgentMemoryOptions & {
    /** An existing client — the store never closes it. Takes precedence over the connection options. */
    client?: RedisClientLike;
    /** `redis://` connection string (default: `REDIS_URL`, then host/port/password, then `localhost:6379`). */
    url?: string;
    host?: string;
    port?: number;
    password?: string;
    /** Key namespace (default `anteros:agent-memory`). */
    prefix?: string;
    /**
     * Expiry of a thread — a duration string like `'7d'`, refreshed on every save.
     * `false` → no expiry, omitted → kept forever.
     */
    ttl?: string | false;
};

/** Structured output request — the answer is parsed and validated against `schema`. */
export type AgentStructuredOutput = {
    schema: Joi.Schema | any;
    /**
     * Name of the schema on the wire — `response_format.json_schema.name`
     * (default: the agent id, sanitized).
     */
    name?: string;
    /** What the object holds, sent to the provider next to the schema. */
    description?: string;
};

/**
 * A tool call that is waiting for its caller's decision — see
 * `AgentTool.approval`. Served on `result.pendingApprovals`.
 */
export type AgentPendingApproval = {
    toolCallId: string;
    name: string;
    args: any;
};

/**
 * What a caller answers for one pending call:
 * - `true` / `false` — approve or refuse as the model asked;
 * - `{ allow, args }` — **approve with different arguments** (F11): `args` replaces the
 *   arguments the model produced before the tool runs. `allow: false` refuses.
 */
export type AgentApprovalDecision =
    | boolean
    | {
          /** `false` refuses; omitted or `true` runs the tool. */
          allow?: boolean;
          /** Replacement arguments — they are what the tool receives (and what the trace/audit sees). */
          args?: Record<string, any>;
      };

/** A question the model asked through the generated `ask_user` tool (F10). */
export type AgentPendingQuestion = {
    toolCallId: string;
    question: string;
    /** Suggested answers, when the model gave some. */
    options?: string[];
};

/** Options of the generated `ask_user` tool (F10). */
export type AgentAskUserOptions = {
    /** Tool name the model sees (default `'ask_user'`). */
    toolName?: string;
    /** Description shown to the model — say when to ask. */
    description?: string;
};

/**
 * What a paused run needs to go on: **the conversation it stopped on**, and one
 * decision per pending call.
 *
 * ```ts
 * const paused = await agent.generate('Refund order A-1', { thread: 't1' });
 * if (paused.finishReason === 'approval_required') {
 *   await agent.generate('ignored — the run resumes from `messages`', {
 *     thread: 't1',
 *     resume: { messages: paused.messages, decisions: { [paused.pendingApprovals![0]!.toolCallId]: true } },
 *   });
 * }
 * ```
 *
 * The paused step is **not replayed through the model**: the approved tools run and
 * the loop continues, so approving costs exactly one model call. A call left without
 * a decision stays pending — the run pauses again.
 */
export type AgentResume = {
    /** The conversation to continue — `result.messages` of the paused run. */
    messages: AgentMessage[] | AgentMessageInput[];
    /** One decision per pending call, by `toolCallId` — see `AgentApprovalDecision`. */
    decisions?: Record<string, AgentApprovalDecision>;
    /**
     * Answers to the `ask_user` questions of a paused run (F10), by `toolCallId`.
     * A question left without an answer keeps the run paused.
     */
    answers?: Record<string, string>;
};

/**
 * What a run leaves behind at a step boundary — enough to continue it later
 * (`agent.resumeRun()`), whatever killed the process in between.
 *
 * The conversation is **always valid**: an assistant turn with unanswered tool
 * calls is never stored, so replaying it back to the model is safe.
 */
export type AgentRunState = {
    runId: string;
    agentId?: string;
    /** Completed steps. */
    step: number;
    /** The whole conversation as of the last completed step — always valid (no unanswered tool call). */
    messages: AgentMessage[];
    usage: AgentUsage;
    toolStats: AgentToolStats;
    model?: string;
    finishReason?: string;
    /** ISO timestamp. */
    at: string;
};

/**
 * Durable checkpoint of a run — one state per run id, overwritten at every step
 * boundary and cleared when the run completes.
 *
 * ```ts
 * const checkpoint: AgentRunStore = {
 *   load: (runId) => runs.get(runId),
 *   save: (runId, state) => { runs.set(runId, state); },
 *   clear: (runId) => { runs.delete(runId); },
 * };
 * ```
 *
 * The three methods may be synchronous; a failure of `save` never fails the run
 * (it is logged), and the run id is the caller's identity for that run.
 */
export type AgentRunStore = {
    load(runId: string): Promise<AgentRunState | undefined> | AgentRunState | undefined;
    save(runId: string, state: AgentRunState): Promise<void> | void;
    clear(runId: string): Promise<void> | void;
};

export type AgentCallOptions = {
    /** Thread to read from / write to the memory (same as `memory.thread`). */
    thread?: string;
    /** @deprecated Alias of `thread` — kept for compatibility. */
    threadId?: string;
    /** Opaque caller identity (same as `memory.resource`). */
    resource?: string;
    /** @deprecated Alias of `resource` — kept for compatibility. */
    resourceId?: string;
    /** Max model calls for this run (default: the agent's `maxSteps`, then 5). */
    maxSteps?: number;
    /** Window on the replayed history for this run — the **last N** messages. */
    lastMessages?: number;
    /** Override the provider for this call — including `provider.options` (merged). */
    provider?: Partial<AgentProvider>;
    /** Override the instructions for this run. */
    instructions?: string;
    /**
     * Add the generated `ask_user` tool for this run (F10) — the model can ask a
     * clarifying question, the run pauses with `finishReason: 'question_required'`
     * and `result.pendingQuestions`, and resumes with `resume.answers`.
     */
    askUser?: boolean | AgentAskUserOptions;
    /**
     * Files and images sent with this run — a path (server-side) or a
     * `File`/`Blob`/base64 payload (front-end, SDK).
     *
     * ```ts
     * await agent.generate('Summarize this invoice', { files: ['./invoices/2026-01.pdf'] });
     * ```
     */
    files?: AgentAttachment | AgentAttachment[];
    /** Where a **path** attachment is resolved from (default: the process cwd). */
    filesBaseDir?: string;
    /**
     * Tools of this run:
     *
     * - `true` (default) — **every** tool the agent declares
     * - `false` — **none**: the run answers directly (the definitions are not even sent)
     * - `['forecast', 'echo']` — **only these** (an allow-list; an unknown name is ignored)
     * - `{ … }` / `[{ … }]` — extra tools, **merged** with the agent's own
     *
     * ```ts
     * await agent.generate('Trie ce texte.', { tools: false });
     * await agent.generate('Météo ?', { tools: ['forecast'] });
     * ```
     */
    tools?: boolean | string[] | AgentTools;
    /** How the model may use the tools (default `'auto'` — it decides). */
    toolChoice?: AgentToolChoice;
    /**
     * Turns injected into the run — **after** the thread history, **before** the
     * input. They are sent to the model *and* saved into the thread, so they are
     * how a conversation is seeded or a history imported:
     *
     * ```ts
     * await agent.generate('Et pour Lyon ?', {
     *   thread: 'chat-1',
     *   messages: [
     *     { role: 'user', content: 'Quel temps à Paris ?' },
     *     { role: 'assistant', content: '18°C et ensoleillé.' },
     *   ],
     * });
     * ```
     *
     * The block may end on an `assistant` turn (continue a conversation, prime a
     * reply); it is normalized like the input and needs no `thread` to be sent.
     * To write a thread **without** a model call, use `agent.remember()`.
     */
    messages?: AgentInput;
    /** Extended thinking for this run — overrides the agent's `thinking` default. */
    thinking?: AgentThinking;
    /** Abort the run — the partial result is returned, not thrown. */
    signal?: AbortSignal;
    /** Shortcut for `structuredOutput: { schema }`. */
    schema?: Joi.Schema | any;
    /** Ask for a typed object instead of free text. */
    structuredOutput?: AgentStructuredOutput;
    /**
     * Memory of this run — the Mastra-style shorthand:
     *
     * ```ts
     * await agent.generate('Remember my favorite color is blue.', {
     *   memory: { resource: 'user-123', thread: 'conversation-123' },
     * })
     * ```
     *
     * The `memory` block wins over the flat `thread` / `resource` options.
     * `threadId` / `resourceId` are accepted as deprecated aliases.
     */
    memory?: {
        /** Thread to read from and write to (with `resource`, its namespace). */
        thread?: string;
        /** @deprecated Alias of `thread`. */
        threadId?: string;
        /** Caller identity — namespaces the thread and feeds dynamic instructions. */
        resource?: string;
        /** @deprecated Alias of `resource`. */
        resourceId?: string;
        /** Read the history but do not write the run back. */
        readOnly?: boolean;
    };
    /** Called after each model call, before its tools run. */
    onStepFinish?: (step: AgentStep) => void | Promise<void>;
    /**
     * Observations of this run — see `AgentTraceEvent`. Overrides the agent's
     * `onTrace`; a hook that throws is ignored (it never fails the run).
     */
    onTrace?: (event: AgentTraceEvent) => void;
    /**
     * Identifies this run in the trace (`run.start.runId`) — and the key of its
     * durable checkpoint: with a `checkpoint` store, the run saves its state after
     * every completed step under this id, and `agent.resumeRun(runId)` continues it.
     * No `runId` means no checkpoint (a run without identity cannot be resumed).
     */
    runId?: string;
    /**
     * Where this run's state is saved after each completed step — overrides the
     * agent's `checkpoint` for this call. Needs a `runId`.
     */
    checkpoint?: AgentRunStore;
    /**
     * Give up on a single tool after N ms (default: the agent's `toolTimeoutMs`).
     * A tool that times out is reported to the model as an error, and the run goes on.
     */
    toolTimeoutMs?: number;
    /**
     * Run the tools of one step **in parallel** (default `false` — sequential).
     *
     * Only safe when the tools do not write to the same place: two calls of the same
     * tool with the same target can interleave. Read-only tools (`readOnly: true`)
     * already run together without this flag.
     */
    parallelTools?: boolean;
    /**
     * How many tool calls of one step may be in flight at once (default `8`).
     * A model that emits 50 calls in a turn must not open 50 outbound requests.
     */
    maxParallelToolCalls?: number;
    /** Stop cleanly (`finishReason: 'budget'`) once the run used that many tokens. */
    maxTokens?: number;
    /** Stop cleanly once the run has lasted that long, in milliseconds. */
    maxDurationMs?: number;
    /** Stop cleanly once the run cost that much (USD) — needs `provider.pricing`. */
    maxCost?: number;
    /** Prompt budget in **tokens** — the oldest turns are dropped beyond it. */
    contextTokens?: number;
    /** Input/output guardrails for this run — added to the declared ones. */
    guardrails?: AgentGuardrails;
    /**
     * Store what the run produced even when it **fails** (default `false`).
     *
     * Without it, a provider error at step 3 throws and the whole exchange is lost —
     * the tokens are paid and the thread never hears about it. With it, the thread
     * keeps the turns up to the failure, and the next call resumes from there.
     */
    savePartial?: boolean;
    /**
     * Continue a run that paused for an approval instead of starting a new one —
     * see `AgentResume`.
     */
    resume?: AgentResume;
};

/** Aggregate of the tool calls of one run — what `result.toolStats` carries. */
export type AgentToolStats = {
    /** Calls executed (unknown tools and invalid arguments included). */
    calls: number;
    /** Calls that failed, whatever the cause. */
    errors: number;
    /** Failures by code (`AGENT_TOOL_TIMEOUT`, `AGENT_TOOL_UNKNOWN`…). */
    byCode: Record<string, number>;
    /** Abandoned at their deadline (`AGENT_TOOL_TIMEOUT`). */
    timeouts: number;
    /** Sum of the durations of every call, in milliseconds. */
    durationMs: number;
};

/**
 * One milestone of a run, handed to `onTrace` — a **plain** event, not a span.
 *
 * `at` is `Date.now()`; turning the events into spans (durations, parents,
 * attributes) is the caller's job, so no tracing dependency is involved.
 *
 * ```ts
 * const agent = new Agent({
 *   …,
 *   onTrace: (event) => console.log(event.type, event.at),
 * });
 * ```
 */
export type AgentTraceEvent =
    | { type: "run.start"; at: number; agentId?: string; runId?: string; thread?: string; resource?: string }
    | { type: "step.start"; at: number; step: number }
    | { type: "model.end"; at: number; step: number; durationMs: number; model: string; usage: AgentUsage; finishReason: string }
    | { type: "tool.start"; at: number; step: number; tool: string; toolCallId: string; argsModified?: boolean }
    | { type: "tool.end"; at: number; step: number; tool: string; toolCallId: string; durationMs: number; errorCode?: string }
    | { type: "run.end"; at: number; finishReason: string; durationMs: number; usage: AgentUsage; toolStats: AgentToolStats; error?: string };

export type AgentGenerateResult<T = any> = {
    text: string;
    /** Present when a `schema` / `structuredOutput` was requested. */
    object?: T;
    /** Everything the model thought, when `thinking` was on (all steps joined). */
    reasoning?: string;
    toolCalls: AgentToolCall[];
    toolResults: AgentToolResultEntry[];
    /** Aggregate of every tool call of the run — counts, failures, time. */
    toolStats: AgentToolStats;
    steps: AgentStep[];
    usage: AgentUsage;
    finishReason: string;
    /** The complete conversation, ready to be persisted. */
    messages: AgentMessage[];
    /** The model that answered (a fallback may have been used). */
    model?: string;
    /** Sources cited by a hosted tool (`web_search`, `file_search`), in order. */
    citations?: AgentCitation[];
    /** Logs and files produced by hosted code execution. */
    artifacts?: AgentArtifact[];
    /** Present when the run stopped on a budget rather than on an answer. */
    budget?: { limit: "tokens" | "cost" | "duration"; value: number };
    /**
     * Calls waiting for a decision — present (and `finishReason`
     * `'approval_required'`) when a tool declaring `approval: true` was called.
     * Resume the run with `{ resume: { messages, decisions } }`.
     */
    pendingApprovals?: AgentPendingApproval[];
    /**
     * Questions waiting for the caller (F10) — present (and `finishReason`
     * `'question_required'`) when the model called the generated `ask_user` tool.
     * Resume with `{ resume: { messages, answers } }`.
     */
    pendingQuestions?: AgentPendingQuestion[];
    error?: string;
};

/** Incremental event of `agent.stream()`. */
export type AgentStreamChunk =
    | { type: "text"; text: string }
    /** Thinking output — never mixed with the answer. */
    | { type: "reasoning"; text: string }
    | { type: "tool_call"; toolCall: AgentToolCall }
    | { type: "tool_result"; toolResult: AgentToolResultEntry }
    | { type: "step"; step: AgentStep }
    /**
     * A chunk of a **delegated** run, re-emitted by the parent while the sub-agent
     * streams — `name` is the child's id. Only emitted when the parent streams;
     * the child's text never reaches the parent's `textStream`.
     */
    | { type: "subagent"; name: string; chunk: AgentStreamChunk }
    | { type: "finish"; finishReason: string; usage: AgentUsage };

/**
 * `agent.stream()` result — start consuming `textStream` immediately, the
 * promises resolve when the run (tool rounds included) is over.
 */
export type AgentStreamResult<T = any> = {
    /** Every event, tool calls and results included. */
    fullStream: AsyncIterable<AgentStreamChunk>;
    /** Just the text tokens, as they arrive. */
    textStream: AsyncIterable<string>;
    text: Promise<string>;
    /** Everything the model thought, when `thinking` was on — same as `generate()`. */
    reasoning: Promise<string | undefined>;
    object: Promise<T | undefined>;
    toolCalls: Promise<AgentToolCall[]>;
    toolResults: Promise<AgentToolResultEntry[]>;
    /** Aggregate of every tool call of the run — same as `generate()`. */
    toolStats: Promise<AgentToolStats>;
    /** Hosted-tool citations of the run — same as `generate()`. */
    citations: Promise<AgentCitation[] | undefined>;
    /** Hosted-tool artifacts (logs/files) — same as `generate()`. */
    artifacts: Promise<AgentArtifact[] | undefined>;
    /** The model that answered (a fallback may have been used). */
    model: Promise<string | undefined>;
    /** Present when the run stopped on a budget. */
    budget: Promise<{ limit: "tokens" | "cost" | "duration"; value: number } | undefined>;
    steps: Promise<AgentStep[]>;
    usage: Promise<AgentUsage>;
    finishReason: Promise<string>;
    messages: Promise<AgentMessage[]>;
    /** Stop the run — the promises resolve with what has been produced so far. */
    abort: (reason?: string) => void;
};

/**
 * `agent.streamObject()` result — everything `stream()` returns, plus the
 * objects parsed from the text as it arrives.
 *
 * `partialObjectStream` **consumes** the run's text, so a caller chooses either
 * `textStream` or `partialObjectStream` — not both.
 */
export type AgentStreamObjectResult<T = any> = AgentStreamResult<T> & {
    /**
     * A best-effort parse of the answer so far — `undefined` until the partial
     * JSON parses. The final, **validated** object is `result.object`.
     */
    partialObjectStream: AsyncIterable<T | undefined>;
};

/** Instructions — static text, or computed per call (A/B tests, dynamic prompts). */
export type AgentInstructions =
    | string
    | ((ctx: {
        agent: Agent;
        /** Memory thread of the run. */
        thread?: string;
        /** Caller identity — what a per-user prompt branches on. */
        resource?: string;
        /** @deprecated Alias of `thread`. */
        threadId?: string;
        /** @deprecated Alias of `resource`. */
        resourceId?: string;
        rest?: InstanceType<typeof useRest>;
    }) => string | Promise<string>);

/** Actions exposed by the agents HTTP API (`POST /api/:tenant_id/agents/:agent/:action`). */
export type AgentActions =
    /** Agent metadata (tools, model, options) — no model call. */
    | "info"
    /** Run the agent to completion and return the answer. */
    | "generate"
    /** Same run, streamed as Server-Sent Events. */
    | "stream"
    /** Structured output — requires `api.object` to be declared. */
    | "object"
    /** Read a memory thread. */
    | "history"
    /** List a caller's memory threads — requires a store that supports `list`. */
    | "threads"
    /** Forget a memory thread. */
    | "clear";

/** Context handed to an `api.access` rule of an agent. */
export type AgentAccessContext = {
    rest: InstanceType<typeof useRest>;
    /** The agent the request targets. */
    agent: InstanceType<typeof Agent>;
    /** Action being attempted (`generate`, `stream`…). */
    action: string;
    /** Raw request body. */
    body: any;
    /** Input the run would receive. */
    input?: AgentInput;
    /** Memory thread of the run, when the body carried one. */
    thread?: string;
    /** @deprecated Alias of `thread`. */
    threadId?: string;
    error: typeof fn.error;
    jwt: typeof jwt;
    token: { value: string | null; decoded: Record<string, unknown> | null; provided: boolean; expired: boolean };
};

/** Per-action access rules — `'*'` wildcard, same pattern as collections and vars. */
export type AgentAccess = {
    [key in AgentActions | (string & {})]?: boolean | ((ctx: AgentAccessContext) => boolean | Promise<boolean>);
};

/**
 * HTTP API of an agent (declared in `define.Agent({ api })`).
 *
 * ```ts
 * api: {
 *   access: {
 *     info: true,                                  // public metadata
 *     generate: (ctx) => !!ctx.token.value,        // any authenticated caller
 *     stream: (ctx) => !!ctx.token.value,
 *   },
 *   object: { schema: v.object({ … }) },           // enables the `object` action
 * }
 * ```
 */
export type AgentApi = {
    /** Access rules per action — **no rules = denied** (secure by default). */
    access?: AgentAccess;
    /**
     * Schema returned by the `object` action. Declared **server-side** on purpose:
     * a client never dictates the shape, and the answer is really validated.
     */
    /** Schema returned by the `object` action. Declared **server-side** on purpose:
     * a client never dictates the shape, and the answer is really validated.
     */
    object?: AgentStructuredOutput;
};

/**
 * How an agent declares the documents injected into its system prompt — links to
 * markdown files, nothing else:
 *
 * - a **string** is a path or a glob — `.md` only, resolved from the **tenant
 *   directory** (an absolute path is used as-is): `'./docs/*.md'`, `'./guide/ml.md'`,
 *   `'./guides/**\/SKILL.md'`
 * - a **RegExp** is matched against every file of the tenant directory (`.md` only):
 *   `/^runbooks\/.*\.md$/`
 */
export type AgentSkillSource = string | RegExp;

/**
 * A resolved skill — one markdown file with a frontmatter header:
 *
 * ```md
 * ---
 * name: pdf-forms
 * description: Fill, flatten and merge PDF forms. Use for any AcroForm work.
 * license: MIT
 * compatibility: Needs the `pdftk` binary.
 * metadata: { owner: platform }
 * allowed-tools: read_pdf write_pdf
 * ---
 *
 * # Filling a form
 * …
 * ```
 *
 * `name` and `description` are required (the name is kebab-case, 1-64 characters,
 * and must match the containing directory when the file is a `SKILL.md`);
 * everything else is optional. Unknown keys are kept out of the prompt and logged,
 * and a file that is not markdown is never a skill — as is one whose body is empty:
 * a skill *is* the text the model reads.
 *
 * The **`content`** is what the model reads — it is part of the system prompt of
 * every run, so it costs tokens on every call: keep skills short and factual.
 */
export type AgentSkill = {
    /** Kebab-case identifier, unique per agent. */
    name: string;
    /** What the skill does and when to use it (≤ 1024 characters). */
    description: string;
    /** License name or reference to a bundled license file. */
    license?: string;
    /** Environment requirements (≤ 500 characters). */
    compatibility?: string;
    /** Arbitrary key-value pairs — metadata only, never injected. */
    metadata?: Record<string, any>;
    /**
     * Tools the skill may use. Parsed and served by `getSkills()`, **not enforced**
     * by the run (a skill is always in the prompt — there is no activation to scope).
     */
    allowedTools?: string[];
    /** The markdown body — injected as-is, frontmatter stripped. */
    content: string;
    /** Where it came from, relative to the tenant directory. */
    source: string;
};

/**
 * An agent definition — `{tenant.dir}/agents/**\/*.agent.ts`, declared with
 * `define.Agent({ … })`.
 */
/** Names of the built-in tools an agent may opt into (`builtinTools`). */
export type BuiltinToolName =
    | "bun"
    | "shell"
    | "read_file"
    | "write_file"
    | "edit_file"
    | "grep"
    | "ls"
    | "image"
    | "spawn"
    | "browser_control"
    | "archive_file";

/**
 * Options of the built-in tools.
 *
 * `root` is the workspace: every path the file tools accept is resolved inside it
 * (a `..` escape, an absolute path outside, or a symlink leading outside is refused).
 * `shell`, `bun` and `spawn` only use it as their `cwd` — a command is not confined.
 */
export type BuiltinToolsOptions = {
    /** Workspace root (default: `process.cwd()`). */
    root?: string;
    /** Largest file `read_file` accepts, in bytes (default 500 000). */
    maxReadBytes?: number;
    /** Default deadline of `shell` / `bun` / `spawn`, in milliseconds (default 30 000). */
    timeoutMs?: number;
    /** Largest captured output per stream, in bytes (default 200 000). */
    maxOutputBytes?: number;
    /** Viewport and backend of `browser_control` (Bun.WebView). */
    browser?: {
        /** `'webkit'` (macOS, default) or `'chrome'` (cross-platform). */
        backend?: "webkit" | "chrome";
        width?: number;
        height?: number;
    };
};

/** A remote MCP server — its URL and the headers every request carries. */
export type AgentMcpServer = {
    url: string;
    /** Extra headers, e.g. `{ Authorization: 'Bearer <jwt>' }`. */
    headers?: Record<string, string>;
};

export type AgentConfig = {
    _isAgent_?: boolean;
    /** Injected by the loader — the tenant this definition belongs to. */
    _tenant_?: string;
    /** Identifier — required, unique per tenant. */
    id?: string;
    name?: string;
    /**
     * What this prompt **is** — a free string (`'2026-09-24'`, `'v3'`, a commit).
     *
     * Like a workflow's `version`, it is served by `info` and written on every audit
     * entry, so an answer can be traced back to the prompt that produced it.
     */
    version?: string;
    /** What the agent is for — required (served by `info`, read by humans). */
    description?: string;
    instructions: AgentInstructions;
    provider: AgentProvider;
    tools?: AgentTools;
    memory?: AgentMemory;
    /** Max model calls per run (default 5). */
    maxSteps?: number;
    /** Default deadline for one tool call, in ms — see `AgentTool.timeoutMs`. */
    toolTimeoutMs?: number;
    /** Run the tools of one step in parallel by default — see `AgentCallOptions`. */
    parallelTools?: boolean;
    /** Cap the tool calls in flight per step — see `AgentCallOptions`. */
    maxParallelToolCalls?: number;
    /** Default run budget in tokens — see `AgentCallOptions.maxTokens`. */
    maxTokens?: number;
    /** Default wall-clock budget of a run, in milliseconds. */
    maxDurationMs?: number;
    /** Default cost budget (USD) — needs `provider.pricing`. */
    maxCost?: number;
    /** Default prompt budget in tokens — see `AgentCallOptions.contextTokens`. */
    contextTokens?: number;
    /** Guardrails of every run — input before the first call, output before the answer. */
    guardrails?: AgentGuardrails;
    /**
     * Add the generated `ask_user` tool to every run of this agent (F10): the model
     * can ask the caller a clarifying question, the run pauses with
     * `finishReason: 'question_required'`, and resumes with `resume.answers`.
     */
    askUser?: boolean | AgentAskUserOptions;
    /** Store a failed run's conversation by default — see `AgentCallOptions`. */
    savePartial?: boolean;
    /**
     * Default durable checkpoint — a run that declares a `runId` saves its state
     * after each completed step there, and `resumeRun()` continues it. A call's own
     * `checkpoint` wins. See `AgentRunStore`.
     */
    checkpoint?: AgentRunStore;
    /**
     * Observe every run of this agent — see `AgentTraceEvent`. A call's own
     * `onTrace` takes precedence; a hook that throws never fails the run.
     */
    onTrace?: (event: AgentTraceEvent) => void;
    /**
     * Other agents exposed to this one **as tools** — the model decides when to
     * delegate: `agents: [researcher]` (an agent definition, usually the default
     * export of another agent file).
     *
     * Each one becomes a tool named after its `id`, described by its `description`,
     * taking `{ input }` and answering with the sub-agent's text. A local tool with
     * the same name wins.
     */
    agents?: AgentConfig | AgentConfig[];
    /**
     * Remote **MCP servers** whose tools this agent may use: `['https://host/mcp']`
     * or `{ docs: 'https://docs/mcp' }` (the name is for the logs).
     *
     * A server that requires a token takes its headers:
     * `{ docs: { url: 'https://host/mcp', headers: { Authorization: 'Bearer …' } } }`
     * — the framework's own MCP endpoint needs one unless `server.mcp.auth` is off.
     *
     * Connected once, at first use. A remote tool keeps its name; a tool the agent
     * declares itself wins over a remote one of the same name.
     */
    mcp?: string[] | Record<string, string | AgentMcpServer> | AgentMcpServer[];
    /**
     * **Built-in tools**, off by default: `true` enables all of them, an array picks
     * a subset (`['read_file', 'grep', 'ls']`).
     *
     * They are powerful — `shell`, `bun` and `spawn` run code with the process's own
     * permissions, and the file tools write the workspace — so enable them for a
     * coding agent, not for a support bot. A tool the agent declares itself wins over
     * a built-in of the same id, and `tools: false` / an allow-list removes them like
     * any other tool.
     */
    builtinTools?: boolean | BuiltinToolName[];
    /** Options of the built-in tools — workspace root, timeouts, browser size. */
    builtinToolsOptions?: BuiltinToolsOptions;
    /** Default tool choice for every run (default `'auto'`). */
    toolChoice?: AgentToolChoice;
    /** Default reasoning for every run (default off) — overridable per call. */
    thinking?: AgentThinking;
    /**
     * Default window on the replayed history — the **last N** messages of the
     * thread, whatever the store keeps. A cheap way to bound the prompt (a tool
     * round stores several messages, so count is a proxy, not a measure).
     */
    lastMessages?: number;
    /**
     * **Markdown documents injected into the system prompt** of every run —
     * resolved once at load, from `{tenant.dir}`:
     *
     * ```ts
     * define.Agent({
     *   skills: ['./docs/*.md', './guide/ml.md', /^runbooks\/.*\.md$/],
     * })
     * ```
     *
     * Each file carries a frontmatter header (`name`, `description`, `license`,
     * `compatibility`, `metadata`, `allowed-tools`) and its body is what the model
     * reads. A file that is not markdown is skipped (logged); a malformed skill
     * refuses **the agent** at load — the others keep loading. See `AgentSkill`.
     */
    skills?: AgentSkillSource[];
    /** @internal — resolved from `skills` by the loader. */
    _skills_?: AgentSkill[];
    /**
     * The agent's durable scratchpad — see `AgentWorkingMemory`. Needs a store that
     * supports it (the three built-in ones do) and, for the default scope, a
     * `resource` at call time.
     */
    workingMemory?: AgentWorkingMemory;
    /**
     * Memory processors — run in declaration order around the model call:
     * `load` on what it will see, `save` on what will be stored (Mastra-style).
     */
    processors?: AgentMemoryProcessor[];
    enabled?: boolean;
    /** HTTP API — reachable at `POST /api/:tenant_id/agents/:id/:action` once declared. */
    api?: AgentApi;
};

/** Alias of `AgentConfig` — what the loader registers in `cfg.agents`. */
export type AgentDefinition = AgentConfig;

/** Tenant-scoped agent registry — the `agents` member of every context. */
export type TenantAgents = {
    /** The agent instance (tenant-bound), or `undefined`. */
    get(id: string): InstanceType<typeof Agent> | undefined;
    has(id: string): boolean;
    /** Declared agent ids of this tenant. */
    ids(): string[];
    list(): InstanceType<typeof Agent>[];
    /** Re-scan `{tenant.dir}/agents` and rebuild the registry. */
    reload(): Promise<void>;
};
