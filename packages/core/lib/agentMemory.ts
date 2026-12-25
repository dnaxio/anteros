import { AppError } from "./error";
import { parseDuration } from "../utils/func";
import { syncTtlRetention } from "../database/ttl";
import { quackPool, withQuackClient } from "./quackPool";
import { Redis } from "ioredis";
import { createHash } from "node:crypto";
import type { Db } from "mongodb";
import type {
    AgentMemory,
    AgentMemoryContext,
    AgentMemoryOptions,
    AgentMemoryProcessor,
    AgentMemoryState,
    AgentMessage,
    AgentRecallHit,
    AgentRecallRecord,
    AgentSemanticRecallOptions,
    AgentThread,
    CustomAgentMemoryOptions,
    DuckdbAgentMemoryOptions,
    MongoAgentMemoryOptions,
    RedisAgentMemoryOptions,
    RedisClientLike,
} from "../types/agent";
import type { Agent } from "./agent";

/**
 * Conversation stores — `agents.memory`.
 *
 * An agent with a `memory` reads its thread before a run and writes the updated
 * conversation after it. Four implementations ship with the framework:
 *
 * - **`agents.memory.InMemory`** — a `Map` in the process. Fine for a demo, a
 *   script or a single-process server; useless across processes.
 * - **`agents.memory.Mongo`** — one document per thread in a collection **you
 *   name** (`_memories_`, `support_threads`…). Durable, shared by every process,
 *   with a message cap, an optional TTL, a thread list, and replicated by the
 *   replication engine like a declared collection.
 * - **`agents.memory.Redis`** — one key per thread, shared by every process
 *   without MongoDB. Same options, plus a per-thread expiry.
 *
 * All three share the same policy: **a thread is bounded** (`maxMessages`, default
 * 100 — the oldest messages are dropped on save) and **namespaced per caller**
 * (`resourceId:threadId`, unless `scoped: false`).
 */

/** Default `maxMessages` — the cap is applied on every save. */
const DEFAULT_MAX_MESSAGES = 100;
const DEFAULT_LIST_LIMIT = 20;

/** Thread title derived from the first user message (the document's, set once). */
const TITLE_MAX = 80;

/**
 * Reject the one character that makes the scoped key ambiguous (#58).
 *
 * A scoped thread is stored under `${resourceId}:${threadId}`; a `:` inside either
 * part lets two distinct pairs produce the same key, and one conversation would be
 * read, overwritten or cleared by another. Emails, UUIDs, dots and slashes stay
 * valid — only the separator is reserved.
 */
function assertKeyPart(value: string, label: "thread" | "resource"): void {
    if (!value.includes(":")) return;
    throw new AppError(
        `A ${label} id cannot contain ':' — it is the scope separator of a thread key`,
        { status: 400, code: "AGENT_MEMORY_KEY_INVALID" },
    );
}

/**
 * The document key of a thread.
 *
 * With `scoped` (default) the caller identity prefixes the id, so two callers
 * using the same `threadId` never share a conversation. A missing `resourceId`
 * falls back to the bare id — no separator, so no ambiguity.
 */
function threadKey(threadId: string, ctx?: AgentMemoryContext, scoped = true): string {
    const resourceId = ctx?.resourceId;
    if (!scoped || !resourceId) return threadId;
    assertKeyPart(resourceId, "resource");
    assertKeyPart(threadId, "thread");
    return `${resourceId}:${threadId}`;
}

/**
 * Keep the last `maxMessages` — the cap is a hard limit, and the opening
 * `system` (or `developer`) message, when there is one, takes one of the slots
 * instead of being the first casualty of a long conversation.
 */
function trimMessages(messages: AgentMessage[], maxMessages: number): AgentMessage[] {
    if (messages.length <= maxMessages) return messages;

    const opening = messages[0]?.role === "system" || messages[0]?.role === "developer" ? messages[0] : undefined;
    const budget = Math.max(0, maxMessages - (opening ? 1 : 0));
    const kept = budget === 0 ? [] : messages.slice(messages.length - budget);
    return opening ? [opening, ...kept] : kept;
}

function threadTitle(messages: AgentMessage[]): string | undefined {
    const first = messages.find((message) => message.role === "user");
    const text = typeof first?.content === "string"
        ? first.content
        : Array.isArray(first?.content)
            ? first.content.filter((part) => part.type === "text").map((part) => (part as any).text).join(" ")
            : "";
    const title = text.trim().replace(/\s+/g, " ");
    if (!title) return undefined;
    return title.length > TITLE_MAX ? `${title.slice(0, TITLE_MAX - 1)}…` : title;
}

function cloneMessages(messages: AgentMessage[]): AgentMessage[] {
    return messages.map((message) => ({ ...message }));
}

// ─── Compaction (the summarising processor) ──────────────────────────────

/** Options of `agents.memory.summarize()`. */
export type SummarizeOptions = {
    /** The agent that **writes** the summary — a cheap model is the whole point. */
    agent: Agent;
    /** Turns kept verbatim at the end of the thread (default 10). */
    keep?: number;
    /** Start compacting above this many messages (default `keep * 3`). */
    threshold?: number;
    /** Build the prompt from the turns being dropped (default: a transcript). */
    prompt?: (dropped: AgentMessage[]) => string;
};

/** A conversation, as text — what the summariser is asked to condense. */
function transcript(messages: AgentMessage[]): string {
    return messages
        .map((message) => {
            const content = typeof message.content === "string"
                ? message.content
                : Array.isArray(message.content)
                    ? message.content.map((part: any) => (part?.type === "text" ? part.text : `[${part?.type}]`)).join(" ")
                    : "";
            return `${message.role}: ${content}`;
        })
        .join("\n");
}

/** How a summary re-enters the conversation — one turn, clearly labelled. */
function summaryTurn(summary: string): AgentMessage {
    return { role: "user", content: `[Summary of the conversation so far]\n${summary}` };
}

/**
 * A `load` processor that **compacts a thread that grew too long**: the turns older
 * than the last `keep` are replaced by a summary written by another agent.
 *
 * ```ts
 * const compact = new Agent({
 *   id: 'compact', description: 'Condenses a conversation.',
 *   instructions: 'You condense conversations into dense factual notes.',
 *   provider: { model: 'gpt-4o-mini' },
 * });
 *
 * define.Agent({ …, memory, processors: [agents.memory.summarize({ agent: compact, keep: 12 })] });
 * ```
 *
 * Why a processor and not a store option: the framework ships no token counter and
 * no default model — the summariser is **yours**, and so is the prompt (a tenant
 * condenses a support thread and a legal review very differently). The summary is
 * **cached in the store's state** (for the thread it belongs to) and only refreshed
 * once the window has moved on by `keep` turns, so a long conversation costs one
 * summary per `keep` turns — and the prompt prefix stays stable between refreshes,
 * which is what a provider cache wants.
 *
 * A store without `getState`/`setState` simply writes no summary: the thread is
 * compacted on every run instead of once in a while.
 */
function summarize(options: SummarizeOptions): AgentMemoryProcessor {
    const keep = Math.max(1, Math.floor(options.keep ?? 10));
    const threshold = Math.max(keep + 1, Math.floor(options.threshold ?? keep * 3));
    const build = options.prompt ?? ((dropped: AgentMessage[]) => [
        "Summarize the conversation below into a dense factual note.",
        "Keep names, identifiers, decisions, numbers and open questions. State what was asked and what was answered.",
        "Reply with the summary only — no preamble.",
        "",
        transcript(dropped),
    ].join("\n"));

    return {
        id: "summarize",
        async load(messages, ctx) {
            if (messages.length <= threshold) return;

            const opening = messages[0]?.role === "system" || messages[0]?.role === "developer" ? messages[0] : undefined;
            const body = opening ? messages.slice(1) : messages;
            const dropped = body.slice(0, Math.max(0, body.length - keep));
            if (!dropped.length) return;

            const tail = body.slice(-keep);
            const head = opening ? [opening] : [];

            // Cached in the store's state: a summary recomputed on every turn would
            // cost a model call each time **and** move the prompt prefix
            const key = `summary:${ctx.thread ?? ctx.resourceId ?? "default"}`;
            const cached = (await ctx.memory?.getState?.(key, ctx))?.value as { summary: string; until: number } | undefined;
            if (cached && dropped.length - cached.until < keep) {
                return [...head, summaryTurn(cached.summary), ...tail];
            }

            const written = await options.agent.generate(build(dropped));
            const summary = (written.text ?? "").trim();
            if (!summary) return;

            await ctx.memory?.setState?.(key, { value: { summary, until: dropped.length }, updatedAt: new Date() }, ctx);
            return [...head, summaryTurn(summary), ...tail];
        },
    };
}

// ─── In-memory ──────────────────────────────────────────────────────────

/**
 * In-process conversation store — the default when an agent declares no
 * `memory`.
 *
 * ```ts
 * import { agents } from '@anteros/core'
 * const memory = new agents.memory.InMemory({ maxMessages: 40 })
 * ```
 *
 * One `Map` per process: in a multi-process deployment (`reusePort`, several
 * containers) each process has its own threads — use `agents.memory.Mongo()`
 * when a conversation must be shared.
 */
export class InMemoryAgentMemory implements AgentMemory {
    #threads = new Map<string, { messages: AgentMessage[]; title?: string; createdAt: Date; updatedAt: Date }>();
    #states = new Map<string, AgentMemoryState>();
    #maxMessages: number;
    #scoped: boolean;

    constructor(options: AgentMemoryOptions = {}) {
        this.#maxMessages = Math.max(1, options.maxMessages ?? DEFAULT_MAX_MESSAGES);
        this.#scoped = options.scoped ?? true;
    }

    get(threadId: string, ctx?: AgentMemoryContext): AgentMessage[] {
        const thread = this.#threads.get(threadKey(threadId, ctx, this.#scoped));
        return thread ? cloneMessages(thread.messages) : [];
    }

    save(threadId: string, messages: AgentMessage[], ctx?: AgentMemoryContext): void {
        const key = threadKey(threadId, ctx, this.#scoped);
        const existing = this.#threads.get(key);
        const trimmed = trimMessages(messages, this.#maxMessages);

        this.#threads.set(key, {
            messages: cloneMessages(trimmed),
            title: existing?.title ?? threadTitle(trimmed),
            createdAt: existing?.createdAt ?? new Date(),
            updatedAt: new Date(),
        });
    }

    clear(threadId: string, ctx?: AgentMemoryContext): void {
        this.#threads.delete(threadKey(threadId, ctx, this.#scoped));
    }

    list(ctx?: AgentMemoryContext & { limit?: number }): AgentThread[] {
        if (this.#scoped && ctx?.resourceId) assertKeyPart(ctx.resourceId, "resource");
        const prefix = this.#scoped && ctx?.resourceId ? `${ctx.resourceId}:` : "";
        return [...this.#threads.entries()]
            .filter(([key]) => (prefix ? key.startsWith(prefix) : true))
            .map(([key, thread]) => ({
                threadId: prefix ? key.slice(prefix.length) : key,
                resourceId: ctx?.resourceId,
                title: thread.title,
                messages: thread.messages.length,
                createdAt: thread.createdAt,
                updatedAt: thread.updatedAt,
            }))
            .sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime())
            .slice(0, ctx?.limit ?? DEFAULT_LIST_LIMIT);
    }

    /** Thread keys currently held — debugging helper. */
    threads(): string[] {
        return [...this.#threads.keys()];
    }

    getState(key: string): AgentMemoryState | undefined {
        const state = this.#states.get(key);
        return state ? { ...state } : undefined;
    }

    setState(key: string, value: AgentMemoryState): void {
        this.#states.set(key, { ...value });
    }

    clearState(key: string): void {
        this.#states.delete(key);
    }
}

// ─── MongoDB ────────────────────────────────────────────────

/**
 * Durable conversation store — one document per thread in the tenant database.
 *
 * ```ts
 * export default define.Agent({
 *   // …
 *   memory: new agents.memory.Mongo({ collection: '_memories_', maxMessages: 60, ttl: '180d' }),
 * })
 * ```
 *
 * The **collection name is required**: the threads are your data, they live where
 * you decide, and the replication engine copies that collection like a declared
 * one (the loader publishes it — opt out of it with `replication.exclude: ['memory']`).
 *
 * Writes go through the **context's** `rest` (the tenant database), exactly like
 * a tool: register it in the definition and every tenant keeps its own threads.
 * The collection and its indexes are created on first use — never at boot.
 */
export class MongoAgentMemory implements AgentMemory {
    #options: MongoAgentMemoryOptions;
    #ready = new WeakMap<Db, Promise<void>>();

    constructor(options: MongoAgentMemoryOptions) {
        if (!options?.collection) {
            throw new AppError(
                "A Mongo memory store needs its `collection` — `new agents.memory.Mongo({ collection: '_memories_' })`",
                { status: 500, code: "AGENT_MEMORY_COLLECTION_REQUIRED" },
            );
        }
        this.#options = options;
    }

    /** Collection holding the threads, in the tenant database. */
    get collection(): string {
        return this.#options.collection;
    }

    /** The replication engine copies this collection — see `syncAgents()`. */
    collections(): string[] {
        return [this.#options.collection, this.stateCollection];
    }

    /**
     * Where the working memory lives: `${collection}__state`, derived so a tenant
     * names one collection and gets both (the threads, and the scratchpads).
     */
    get stateCollection(): string {
        return `${this.#options.collection}__state`;
    }

    async getState(key: string, ctx?: AgentMemoryContext): Promise<AgentMemoryState | undefined> {
        const db = this.#db(ctx);
        const doc: any = await db.collection(this.stateCollection).findOne({ _id: key as any });
        return doc ? { value: doc.value, updatedAt: doc.updatedAt } : undefined;
    }

    async setState(key: string, value: AgentMemoryState, ctx?: AgentMemoryContext): Promise<void> {
        const db = this.#db(ctx);
        await db.collection(this.stateCollection).updateOne(
            { _id: key as any },
            {
                $set: { value: value.value, updatedAt: value.updatedAt ?? new Date() },
                $setOnInsert: { createdAt: new Date() },
            },
            { upsert: true },
        );
    }

    async clearState(key: string, ctx?: AgentMemoryContext): Promise<void> {
        const db = this.#db(ctx);
        await db.collection(this.stateCollection).deleteOne({ _id: key as any });
    }

    #db(ctx?: AgentMemoryContext): Db {
        const db: any = (ctx?.rest as any)?.db;
        if (!db?.collection) {
            throw new AppError(
                'A Mongo memory store needs a `rest` — resolve the agent from a context (`agents.get(id)`) or pass one (`agents.get(tenantId, id, rest)`)',
                { status: 500, code: "AGENT_MEMORY_NO_REST" },
            );
        }
        return db as Db;
    }

    /** Indexes and retention, once per database connection. */
    #ensure(db: Db): Promise<void> {
        let pending = this.#ready.get(db);
        if (pending) return pending;

        pending = (async () => {
            try {
                const collection = db.collection(this.collection);
                // `list()` — the caller's most recent threads
                await collection.createIndex({ resourceId: 1, updatedAt: -1 }, { background: true });
                if (this.#options.ttl !== undefined) {
                    await syncTtlRetention(db, {
                        collection: this.collection,
                        index: `${this.collection}_updatedAt_ttl`,
                        field: "updatedAt",
                        retention: this.#options.ttl,
                        label: "Agent memory",
                    });
                }
            } catch (err: any) {
                // Never fatal: a missing index costs performance, not correctness
                console.error(`Agent memory index setup failed: ${err?.message}`);
            }
        })();

        this.#ready.set(db, pending);
        return pending;
    }

    async get(threadId: string, ctx?: AgentMemoryContext): Promise<AgentMessage[]> {
        const db = this.#db(ctx);
        await this.#ensure(db);

        const doc: any = await db.collection(this.collection).findOne({
            _id: threadKey(threadId, ctx, this.#options.scoped ?? true) as any,
        });
        return (doc?.messages ?? []) as AgentMessage[];
    }

    async save(threadId: string, messages: AgentMessage[], ctx?: AgentMemoryContext): Promise<void> {
        const db = this.#db(ctx);
        await this.#ensure(db);

        const scoped = this.#options.scoped ?? true;
        const trimmed = trimMessages(messages, Math.max(1, this.#options.maxMessages ?? DEFAULT_MAX_MESSAGES));
        const now = new Date();

        await db.collection(this.collection).updateOne(
            { _id: threadKey(threadId, ctx, scoped) as any },
            {
                $set: {
                    threadId,
                    resourceId: ctx?.resourceId,
                    agentId: ctx?.agentId,
                    messages: trimmed,
                    updatedAt: now,
                },
                // The title and the creation date tell the story of the thread —
                // a later save must not overwrite them.
                $setOnInsert: {
                    createdAt: now,
                    ...(threadTitle(trimmed) ? { title: threadTitle(trimmed) } : {}),
                },
            },
            { upsert: true },
        );
    }

    async clear(threadId: string, ctx?: AgentMemoryContext): Promise<void> {
        const db = this.#db(ctx);
        await this.#ensure(db);

        const key = threadKey(threadId, ctx, this.#options.scoped ?? true);
        await db.collection(this.collection).deleteOne({ _id: key as any });
    }

    async list(ctx?: AgentMemoryContext & { limit?: number }): Promise<AgentThread[]> {
        const db = this.#db(ctx);
        await this.#ensure(db);

        const scoped = this.#options.scoped ?? true;
        if (scoped && ctx?.resourceId) assertKeyPart(ctx.resourceId, "resource");
        const filter = scoped && ctx?.resourceId ? { resourceId: ctx.resourceId } : {};

        const docs: any[] = await db.collection(this.collection)
            .find(filter)
            .sort({ updatedAt: -1 })
            .limit(ctx?.limit ?? DEFAULT_LIST_LIMIT)
            .toArray();

        return docs.map((doc) => ({
            threadId: doc.threadId ?? doc._id,
            resourceId: doc.resourceId,
            title: doc.title,
            messages: Array.isArray(doc.messages) ? doc.messages.length : 0,
            createdAt: doc.createdAt,
            updatedAt: doc.updatedAt,
        }));
    }
}

// ─── Custom store ───────────────────────────────────────────────────────

/**
 * Build a conversation store from your own handlers — the framework applies the
 * same policy as the built-in stores, so a handler only reads and writes.
 *
 * - **scoping** — the key it receives is `resourceId:threadId` when `scoped`
 *   (default) and a caller identity is present, the bare thread id otherwise;
 * - **cap** — `save` receives at most `maxMessages` messages (default 100), the
 *   opening `system`/`developer` message kept first;
 * - **optional parts** — `list`, `getState`, `setState`, `clearState` and
 *   `collections` exist on the returned store **only if you provide them**.
 *
 * ```ts
 * import { agents } from "@anteros/core";
 *
 * define.Agent({
 *   // …
 *   memory: agents.memory.custom({
 *     name: "sqlite",
 *     maxMessages: 50,
 *     get: async (key) => db.thread(key),
 *     save: async (key, messages) => db.write(key, messages),
 *     clear: async (key) => db.drop(key),
 *   }),
 * });
 * ```
 *
 * A store used through `workingMemory` also needs `getState` / `setState`; without
 * them the scratchpad is simply inert, as with any other store.
 */
function customAgentMemory(options: CustomAgentMemoryOptions): AgentMemory {
    for (const handler of ["get", "save", "clear"] as const) {
        if (typeof (options as any)?.[handler] !== "function") {
            throw new AppError(
                `A custom memory${options?.name ? ` '${options.name}'` : ""} needs \`${handler}\` — agents.memory.custom({ get, save, clear, … })`,
                { status: 500, code: "AGENT_MEMORY_HANDLER_REQUIRED" },
            );
        }
    }

    const scoped = options.scoped ?? true;
    const maxMessages = Math.max(1, options.maxMessages ?? DEFAULT_MAX_MESSAGES);
    const resolved = (threadId: string, ctx?: AgentMemoryContext) => threadKey(threadId, ctx, scoped);

    const memory: AgentMemory = {
        get: (threadId, ctx) => options.get(resolved(threadId, ctx), ctx ?? {}),
        save: (threadId, messages, ctx) =>
            options.save(resolved(threadId, ctx), trimMessages(messages, maxMessages), ctx ?? {}),
        clear: (threadId, ctx) => options.clear(resolved(threadId, ctx), ctx ?? {}),
    };

    if (options.list) memory.list = (ctx) => options.list!(ctx ?? {});
    if (options.getState) memory.getState = (key, ctx) => options.getState!(key, ctx ?? {});
    if (options.setState) memory.setState = (key, value, ctx) => options.setState!(key, value, ctx ?? {});
    if (options.clearState) memory.clearState = (key, ctx) => options.clearState!(key, ctx ?? {});
    if (options.collections) memory.collections = () => options.collections!();

    return memory;
}

// ─── Semantic recall ────────────────────────────────────────────────────

/** The text of a message, or `''` when it carries none (tool call, media-only). */
function recallText(message: AgentMessage): string {
    const content: any = message.content;
    if (typeof content === "string") return content.trim();
    if (Array.isArray(content)) {
        return content
            .filter((part: any) => part?.type === "text" && typeof part.text === "string")
            .map((part: any) => part.text)
            .join(" ")
            .trim();
    }
    return "";
}

/** Stable id of an indexed message — two identical turns collapse onto one hit. */
function recallId(message: AgentMessage, text: string): string {
    return createHash("sha1").update(`${message.role}\0${text}`).digest("hex");
}

const RECALL_HEADER = "Relevant past exchanges (semantic recall):";

/**
 * A `load` / `save` processor that recalls past messages **by meaning** — the
 * framework's projection of Mastra's `semanticRecall`.
 *
 * - `load` embeds the last user message as a **query**, searches your index, and
 *   prepends the hits as a system message (only when there are hits).
 * - `save` embeds the new user / assistant / tool messages as **passages** and
 *   hands them to `upsert`. Without `upsert` it only recalls (index filled
 *   elsewhere); without `search` it does not run at all.
 *
 * Same option names as Mastra: `topK`, `messageRange`, `scope` (`'thread'` or
 * `'resource'`), `filter`. `messageRange` is forwarded to the store: expanding a
 * hit into its surrounding messages belongs to the index, not to the prompt.
 *
 * ```ts
 * processors: [
 *   agents.memory.semanticRecall({
 *     topK: 3,
 *     messageRange: 2,
 *     scope: "resource",
 *     embed: (texts, kind) => embedder(texts, kind),   // → number[][]
 *     search: (vector, query) => vectorStore.search(vector, query),
 *     upsert: (records) => vectorStore.upsert(records),
 *   }),
 * ],
 * ```
 */
function semanticRecall(options: AgentSemanticRecallOptions): AgentMemoryProcessor {
    if (typeof options?.embed !== "function" || typeof options?.search !== "function") {
        throw new AppError(
            "A semantic recall processor needs `embed` and `search` — agents.memory.semanticRecall({ embed, search, … })",
            { status: 500, code: "AGENT_RECALL_HANDLER_REQUIRED" },
        );
    }

    const topK = Math.max(1, Math.trunc(options.topK ?? 3));
    const messageRange = Math.max(0, Math.trunc(options.messageRange ?? 2));
    const scope = options.scope === "resource" ? "resource" : "thread";
    const format = options.format
        ?? ((hits: AgentRecallHit[]) => hits.map((hit) => `- ${hit.text}`).join("\n"));

    // A message is embedded once per process. The id is content-based and stable
    // across restarts, so the store can deduplicate what it already holds.
    const indexed = new Set<string>();

    return {
        id: "semantic-recall",

        async load(messages, ctx) {
            const question = [...messages].reverse().find((message) => message.role === "user");
            const text = question ? recallText(question) : "";
            if (!text) return messages;

            const [vector] = await options.embed([text], "query");
            if (!vector?.length) return messages;

            const hits = await options.search(vector, {
                topK,
                messageRange,
                scope,
                ...(options.filter ? { filter: options.filter } : {}),
                ...(ctx?.thread ? { thread: ctx.thread } : {}),
                ...(ctx?.resourceId ? { resourceId: ctx.resourceId } : {}),
            }, ctx);
            if (!hits?.length) return messages;

            const rendered = format(hits).trim();
            if (!rendered) return messages;

            return [{ role: "system", content: `${RECALL_HEADER}\n${rendered}` }, ...messages];
        },

        async save(messages, ctx) {
            if (typeof options.upsert !== "function") return messages;

            const seen = new Set<string>();
            const fresh = messages
                .filter((message) => message.role !== "system" && message.role !== "developer")
                .map((message) => ({ message, text: recallText(message) }))
                .filter(({ text }) => !!text)
                .map((entry) => ({ ...entry, id: recallId(entry.message, entry.text) }))
                .filter((entry) => {
                    if (indexed.has(entry.id) || seen.has(entry.id)) return false;
                    seen.add(entry.id);
                    return true;
                });
            if (!fresh.length) return messages;

            const vectors = await options.embed(fresh.map((entry) => entry.text), "passage");
            const records: AgentRecallRecord[] = fresh
                .map((entry, index) => ({
                    id: entry.id,
                    text: entry.text,
                    vector: vectors[index] ?? [],
                    role: entry.message.role,
                    ...(ctx?.thread ? { thread: ctx.thread } : {}),
                    ...(ctx?.resourceId ? { resourceId: ctx.resourceId } : {}),
                }))
                .filter((record) => record.vector.length);
            if (!records.length) return messages;

            await options.upsert(records, ctx);
            for (const record of records) indexed.add(record.id);
            return messages;
        },
    };
}

export {
    DEFAULT_MAX_MESSAGES,
    customAgentMemory,
    semanticRecall,
    summarize,
    threadKey,
    threadTitle,
    trimMessages,
};

// ─── Redis ──────────────────────────────────────────────────────────────

/**
 * Redis conversation store — shared by every process, no MongoDB involved.
 *
 * ```ts
 * memory: new agents.memory.Redis({ url: Bun.env.REDIS_URL, ttl: '7d' })
 * ```
 *
 * Layout (one key per thread, one sorted set per caller):
 *
 * ```
 * anteros:agent-memory:<tenant>:thread:<resourceId>:<threadId>   → JSON
 * anteros:agent-memory:<tenant>:resource:<resourceId>            → ZSET (score = updatedAt)
 * ```
 *
 * The **tenant is part of every key** (unlike the Mongo store, whose database is
 * already per tenant): a store instance created once at module scope can serve
 * several tenants without mixing their conversations — and refuses to run without
 * a tenant rather than putting everyone in one bucket.
 *
 * The caller index is what `list()` reads; it is pruned of threads that expired,
 * and it expires on the same TTL as the threads it points to.
 */
export class RedisAgentMemory implements AgentMemory {
    #options: RedisAgentMemoryOptions;
    #client?: RedisClientLike;

    constructor(options: RedisAgentMemoryOptions = {}) {
        this.#options = options;
        this.#client = options.client;
    }

    /** Key namespace. */
    get prefix(): string {
        return this.#options.prefix ?? "anteros:agent-memory";
    }

    /** The `ioredis` client, created on first use (`lazyConnect`). */
    #redis(): RedisClientLike {
        if (this.#client) return this.#client;

        const { url, host, port, password } = this.#options;
        const connection = url
            ?? Bun.env.REDIS_URL
            ?? (host || Bun.env.REDIS_HOST
                ? {
                    host: host ?? Bun.env.REDIS_HOST,
                    port: port ?? (Bun.env.REDIS_PORT ? Number(Bun.env.REDIS_PORT) : 6379),
                    password: password ?? Bun.env.REDIS_PASSWORD,
                }
                : "redis://localhost:6379");

        // `lazyConnect`: defining the agent (module scope) must not open a socket
        this.#client = new Redis(connection as any, { lazyConnect: true }) as unknown as RedisClientLike;
        return this.#client;
    }

    /** A thread lives with its tenant: mixing them in one bucket is a data leak. */
    #namespace(ctx?: AgentMemoryContext): string {
        const tenant = ctx?.tenant;
        if (!tenant) {
            throw new AppError(
                "A Redis memory store needs the tenant — resolve the agent from a context (`agents.get(id)`)",
                { status: 500, code: "AGENT_MEMORY_NO_TENANT" },
            );
        }
        return tenant;
    }

    #threadKey(threadId: string, ctx?: AgentMemoryContext): string {
        const scoped = this.#options.scoped ?? true;
        return `${this.prefix}:${this.#namespace(ctx)}:thread:${threadKey(threadId, ctx, scoped)}`;
    }

    #resourceKey(ctx?: AgentMemoryContext): string {
        const resourceId = ctx?.resourceId ?? "-";
        assertKeyPart(resourceId, "resource");
        return `${this.prefix}:${this.#namespace(ctx)}:resource:${resourceId}`;
    }

    #stateKey(key: string, ctx?: AgentMemoryContext): string {
        return `${this.prefix}:${this.#namespace(ctx)}:state:${key}`;
    }

    /** `ttl` as Redis seconds. */
    #seconds(): number | null {
        const ttl = this.#options.ttl;
        if (ttl === undefined || ttl === false) return null;
        const ms = parseDuration(ttl);
        if (ms === null) throw new AppError(`Invalid memory ttl '${ttl}' — expected a duration like '7d'`, {
            status: 500, code: "AGENT_MEMORY_INVALID_TTL",
        });
        return Math.max(1, Math.ceil(ms / 1000));
    }

    async get(threadId: string, ctx?: AgentMemoryContext): Promise<AgentMessage[]> {
        const raw = await this.#redis().get(this.#threadKey(threadId, ctx));
        if (!raw) return [];
        try {
            return (JSON.parse(raw)?.messages ?? []) as AgentMessage[];
        } catch {
            // Corrupted entry — never let it break a run
            console.error(`Agent memory: unreadable thread '${threadId}' in Redis`);
            return [];
        }
    }

    async save(threadId: string, messages: AgentMessage[], ctx?: AgentMemoryContext): Promise<void> {
        const redis = this.#redis();
        const scoped = this.#options.scoped ?? true;
        const key = this.#threadKey(threadId, ctx);
        const trimmed = trimMessages(messages, Math.max(1, this.#options.maxMessages ?? DEFAULT_MAX_MESSAGES));

        // `title` and `createdAt` belong to the first exchange: Redis has no
        // `$setOnInsert`, so the previous value is read back before writing.
        const raw = await redis.get(key);
        const previous = raw ? (() => { try { return JSON.parse(raw); } catch { return null; } })() : null;

        const now = new Date();
        const payload = {
            threadId,
            resourceId: ctx?.resourceId,
            agentId: ctx?.agentId,
            title: previous?.title ?? threadTitle(trimmed),
            messages: trimmed,
            createdAt: previous?.createdAt ?? now.toISOString(),
            updatedAt: now.toISOString(),
        };

        const seconds = this.#seconds();
        if (seconds) await redis.set(key, JSON.stringify(payload), "EX", seconds);
        else await redis.set(key, JSON.stringify(payload));

        // The caller index — what `list()` walks
        if (scoped && ctx?.resourceId) {
            const index = this.#resourceKey(ctx);
            await redis.zadd(index, now.getTime(), threadKey(threadId, ctx, true));
            // An index that outlives its threads would grow forever
            if (seconds) await redis.expire(index, seconds);
        }
    }

    async clear(threadId: string, ctx?: AgentMemoryContext): Promise<void> {
        const redis = this.#redis();
        await redis.del(this.#threadKey(threadId, ctx));
        if ((this.#options.scoped ?? true) && ctx?.resourceId) {
            await redis.zrem(this.#resourceKey(ctx), threadKey(threadId, ctx, true));
        }
    }

    async getState(key: string, ctx?: AgentMemoryContext): Promise<AgentMemoryState | undefined> {
        const raw = await this.#redis().get(this.#stateKey(key, ctx));
        if (!raw) return undefined;
        try {
            const parsed = JSON.parse(raw);
            return { value: parsed?.value, updatedAt: parsed?.updatedAt ? new Date(parsed.updatedAt) : undefined };
        } catch {
            return undefined;
        }
    }

    async setState(key: string, value: AgentMemoryState, ctx?: AgentMemoryContext): Promise<void> {
        // No expiry: a profile must outlive the conversation that created it
        await this.#redis().set(this.#stateKey(key, ctx), JSON.stringify({
            value: value.value,
            updatedAt: (value.updatedAt ?? new Date()).toISOString(),
        }));
    }

    async clearState(key: string, ctx?: AgentMemoryContext): Promise<void> {
        await this.#redis().del(this.#stateKey(key, ctx));
    }

    async list(ctx?: AgentMemoryContext & { limit?: number }): Promise<AgentThread[]> {
        const redis = this.#redis();
        const index = this.#resourceKey(ctx);
        const limit = ctx?.limit ?? DEFAULT_LIST_LIMIT;

        const members = await redis.zrevrange(index, 0, limit - 1);
        if (!members.length) return [];

        const raws = await redis.mget(...members.map((member) => `${this.prefix}:${this.#namespace(ctx)}:thread:${member}`));

        const threads: AgentThread[] = [];
        const stale: string[] = [];

        members.forEach((member, position) => {
            const raw = raws[position];
            if (!raw) { stale.push(member); return; } // expired or cleared behind our back
            try {
                const doc = JSON.parse(raw);
                threads.push({
                    threadId: doc.threadId ?? member,
                    resourceId: doc.resourceId,
                    title: doc.title,
                    messages: Array.isArray(doc.messages) ? doc.messages.length : 0,
                    createdAt: doc.createdAt ? new Date(doc.createdAt) : undefined,
                    updatedAt: doc.updatedAt ? new Date(doc.updatedAt) : new Date(),
                });
            } catch {
                stale.push(member);
            }
        });

        if (stale.length) await redis.zrem(index, ...stale);
        return threads;
    }

    /** Close the client when the store owns it (a provided one is left alone). */
    async close(): Promise<void> {
        const client: any = this.#client;
        if (this.#options.client || !client) return;
        this.#client = undefined;
        try { await client.quit?.(); } catch { /* already gone */ }
    }
}

/**
 * A **DuckDB** thread store — a local `.duckdb` file, or a remote Quack server,
 * through `@anteros/duckdb` (imported lazily: the native engine is not loaded by a
 * process that never opens this store).
 *
 * Two tables are created on first use: `<table>` for the threads and
 * `<table>__state` for the working memory. The whole thread lives in a `data` JSON
 * column, so its shape can evolve without a migration; `updated_at` is an **epoch in
 * milliseconds** (DuckDB 2.0 refuses a bound `Date` on a `TIMESTAMP` parameter).
 */
export class DuckdbAgentMemory implements AgentMemory {
    #options: DuckdbAgentMemoryOptions & { table: string; url: string };
    #scoped: boolean;
    #maxMessages: number;
    #ttlMs: number | null;
    #stateTable: string;
    #remote: boolean;
    #db: any = null;
    #ready: Promise<any> | null = null;
    /** The tables exist on the shared pool — one DDL per store, not one per borrow. */
    #ensured: Promise<void> | null = null;
    #lastPurge = 0;

    constructor(options: DuckdbAgentMemoryOptions) {
        const table = String(options?.table ?? "").trim();
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(table)) {
            throw new AppError(
                "agents.memory.duckdb needs a `table` — a plain identifier like `agent_threads`",
                { status: 500, code: "AGENT_MEMORY_TABLE_INVALID" },
            );
        }

        const url = String(options.url ?? options.dbPath ?? "").trim().replace(/^quack:\/\//i, "quack:");
        if (!url) {
            throw new AppError(
                "agents.memory.duckdb needs a `url` (quack:host:port) or a `dbPath`",
                { status: 500, code: "AGENT_MEMORY_URL_REQUIRED" },
            );
        }

        let ttlMs: number | null = null;
        if (options.ttl !== undefined && options.ttl !== false) {
            const parsed = parseDuration(options.ttl);
            if (parsed === null) {
                throw new AppError(
                    `Invalid agents.memory.duckdb ttl '${options.ttl}' — expected a duration like '30d'`,
                    { status: 500, code: "AGENT_MEMORY_TTL_INVALID" },
                );
            }
            ttlMs = parsed;
        }

        this.#options = { ...options, table, url };
        this.#scoped = options.scoped ?? true;
        this.#maxMessages = Math.max(1, options.maxMessages ?? DEFAULT_MAX_MESSAGES);
        this.#ttlMs = ttlMs;
        this.#stateTable = `${table}__state`;
        this.#remote = /^quack:/i.test(url);
    }

    /**
     * The underlying client — the instance of a local file, or the shared pool of a
     * Quack endpoint (tests, diagnostics).
     */
    async db(): Promise<any> {
        if (this.#remote) return quackPool(this.#options.url, this.#options.token);
        return this.#open();
    }

    /**
     * Run `work` on a DuckDB client: the dedicated instance of a local file, or a
     * client borrowed from the **shared** pool of a Quack endpoint — one bounded set
     * of sessions for every store pointed at the same server, instead of one session
     * per store (the server refuses new clients past `quack_server_max_connections`).
     */
    async #withDb<T>(work: (db: any) => Promise<T>): Promise<T> {
        if (!this.#remote) return work(await this.#open());
        return withQuackClient(this.#options.url, this.#options.token, async (db: any) => {
            await this.#ensureTables(db);
            return work(db);
        });
    }

    /** Create the two tables once per store — `IF NOT EXISTS` is idempotent, not free. */
    #ensureTables(db: any): Promise<void> {
        if (!this.#ensured) {
            this.#ensured = (async () => {
                // A statement **without** values is shipped to the Quack server as text,
                // which leaves the client's attached-catalog cache without the new
                // table: the next prepared read (a statement with values, run by the
                // client engine) would claim it does not exist. An empty `values` array
                // routes the DDL through the client engine — the attached catalog is its
                // default — so the cache learns the table along with the server.
                const create = (sql: string) => db.exec(sql, []);
                await create(
                    `CREATE TABLE IF NOT EXISTS "${this.#options.table}" ` +
                    `(id VARCHAR PRIMARY KEY, resource_id VARCHAR, data JSON, updated_at BIGINT)`,
                );
                await create(
                    `CREATE TABLE IF NOT EXISTS "${this.#stateTable}" ` +
                    `(id VARCHAR PRIMARY KEY, value JSON, updated_at BIGINT)`,
                );
            })().catch((error) => {
                this.#ensured = null; // a transient failure is retried on the next call
                throw error;
            });
        }
        return this.#ensured;
    }

    #open(): Promise<any> {
        if (this.#db) return Promise.resolve(this.#db);
        if (this.#ready) return this.#ready;

        this.#ready = (async () => {
            const { DuckdbQuackInstance } = await import("@anteros/duckdb");
            const db = new DuckdbQuackInstance({ dbPath: this.#options.url });

            await db.exec(
                `CREATE TABLE IF NOT EXISTS "${this.#options.table}" ` +
                `(id VARCHAR PRIMARY KEY, resource_id VARCHAR, data JSON, updated_at BIGINT)`,
            );
            await db.exec(
                `CREATE TABLE IF NOT EXISTS "${this.#stateTable}" ` +
                `(id VARCHAR PRIMARY KEY, value JSON, updated_at BIGINT)`,
            );

            this.#db = db;
            return db;
        })().catch((error) => {
            this.#ready = null; // a transient failure is retried on the next call
            throw error;
        });

        return this.#ready;
    }

    async get(threadId: string, ctx?: AgentMemoryContext): Promise<AgentMessage[]> {
        return this.#withDb(async (db) => {
            const key = threadKey(threadId, ctx, this.#scoped);
            const { rows } = await db.exec(`SELECT data FROM "${this.#options.table}" WHERE id = $1`, [key]);
            if (!rows.length) return [];
            try {
                const doc = JSON.parse(String(rows[0].data));
                return Array.isArray(doc?.messages) ? (doc.messages as AgentMessage[]) : [];
            } catch {
                return [];
            }
        });
    }

    async save(threadId: string, messages: AgentMessage[], ctx?: AgentMemoryContext): Promise<void> {
        await this.#withDb(async (db) => {
            const key = threadKey(threadId, ctx, this.#scoped);
            const trimmed = trimMessages(messages, this.#maxMessages);
            const resourceId = this.#scoped ? ctx?.resourceId ?? null : null;
            const now = Date.now();

            // One read to keep `createdAt` and `title` — the upsert cannot preserve them
            const previous = await db.exec(`SELECT data FROM "${this.#options.table}" WHERE id = $1`, [key]);
            let doc: any = {};
            try { doc = previous.rows[0] ? JSON.parse(String(previous.rows[0].data)) : {}; } catch { doc = {}; }

            const next = {
                threadId,
                resourceId: resourceId ?? undefined,
                agentId: ctx?.agentId ?? doc.agentId ?? undefined,
                title: doc.title ?? threadTitle(trimmed) ?? undefined,
                messages: trimmed,
                createdAt: doc.createdAt ?? new Date(now).toISOString(),
                updatedAt: new Date(now).toISOString(),
            };

            await db.exec(
                `INSERT INTO "${this.#options.table}" (id, resource_id, data, updated_at) VALUES ($1, $2, $3, $4) ` +
                `ON CONFLICT (id) DO UPDATE SET resource_id = EXCLUDED.resource_id, data = EXCLUDED.data, updated_at = EXCLUDED.updated_at`,
                [key, resourceId, JSON.stringify(next), now],
            );

            await this.#maybePurge(db, now);
        });
    }

    async clear(threadId: string, ctx?: AgentMemoryContext): Promise<void> {
        await this.#withDb(async (db) => {
            const key = threadKey(threadId, ctx, this.#scoped);
            await db.exec(`DELETE FROM "${this.#options.table}" WHERE id = $1`, [key]);
        });
    }

    async getState(key: string, ctx?: AgentMemoryContext): Promise<AgentMemoryState | undefined> {
        return this.#withDb(async (db) => {
            const { rows } = await db.exec(`SELECT value FROM "${this.#stateTable}" WHERE id = $1`, [key]);
            if (!rows.length) return undefined;
            try {
                const parsed = JSON.parse(String(rows[0].value));
                return { value: parsed?.value, updatedAt: parsed?.updatedAt ? new Date(parsed.updatedAt) : undefined };
            } catch {
                return undefined;
            }
        });
    }

    async setState(key: string, value: AgentMemoryState, ctx?: AgentMemoryContext): Promise<void> {
        await this.#withDb(async (db) => {
            const now = Date.now();
            const payload = JSON.stringify({
                value: value.value,
                updatedAt: (value.updatedAt ?? new Date(now)).toISOString(),
            });
            await db.exec(
                `INSERT INTO "${this.#stateTable}" (id, value, updated_at) VALUES ($1, $2, $3) ` +
                `ON CONFLICT (id) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at`,
                [key, payload, now],
            );
            await this.#maybePurge(db, now);
        });
    }

    async clearState(key: string, ctx?: AgentMemoryContext): Promise<void> {
        await this.#withDb(async (db) => {
            await db.exec(`DELETE FROM "${this.#stateTable}" WHERE id = $1`, [key]);
        });
    }

    async list(ctx?: AgentMemoryContext & { limit?: number }): Promise<AgentThread[]> {
        return this.#withDb(async (db) => {
            const table = this.#options.table;
            const scoped = this.#scoped && ctx?.resourceId;
            if (scoped) assertKeyPart(ctx!.resourceId!, "resource");

            const limit = Math.max(1, Math.min(1000, Math.floor(ctx?.limit ?? DEFAULT_LIST_LIMIT)));
            const { rows } = scoped
                ? await db.exec(
                    `SELECT id, data, updated_at FROM "${table}" WHERE resource_id = $1 ORDER BY updated_at DESC LIMIT ${limit}`,
                    [ctx!.resourceId],
                )
                : await db.exec(`SELECT id, data, updated_at FROM "${table}" ORDER BY updated_at DESC LIMIT ${limit}`);

            const threads: AgentThread[] = [];
            for (const row of rows as any[]) {
                try {
                    const doc = JSON.parse(String(row.data));
                    threads.push({
                        threadId: String(doc.threadId ?? row.id),
                        resourceId: doc.resourceId,
                        title: doc.title,
                        messages: Array.isArray(doc.messages) ? doc.messages.length : 0,
                        createdAt: doc.createdAt ? new Date(doc.createdAt) : undefined,
                        updatedAt: doc.updatedAt ? new Date(doc.updatedAt) : new Date(Number(row.updated_at)),
                    });
                } catch { /* a broken row is skipped, never fatal */ }
            }
            return threads;
        });
    }

    /** Retention without a timer: prune on write, at most once an hour. */
    async #maybePurge(db: any, now: number): Promise<void> {
        if (this.#ttlMs === null) return;
        if (now - this.#lastPurge < 60 * 60 * 1000) return;
        this.#lastPurge = now;
        const cutoff = now - this.#ttlMs;
        await db.exec(`DELETE FROM "${this.#options.table}" WHERE updated_at < $1`, [cutoff]).catch(() => {});
        await db.exec(`DELETE FROM "${this.#stateTable}" WHERE updated_at < $1`, [cutoff]).catch(() => {});
    }

    /**
     * Close the local instance (a store is otherwise lazy: nothing is opened until a
     * run). On a Quack endpoint the clients belong to the **shared** pool: they are
     * not closed here, only returned — the pool retires idle ones on its own.
     */
    async close(): Promise<void> {
        const db = this.#db;
        this.#db = null;
        this.#ready = null;
        this.#ensured = null;
        if (db) { try { await db.close(); } catch { /* already gone */ } }
    }
}
