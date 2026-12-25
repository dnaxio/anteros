import type { MongoClientOptions } from "mongodb";

/**
 * Initial synchronization mode — how replication starts when no `_replication_`
 * state exists yet.
 * - `"full"` — backfill everything (default)
 * - `"skip"` — ignore existing documents, start from now
 * - `"latest"` — start from the latest `key` in the source
 * - ISO string / `Date` — start from this date
 */
export type ReplicationInitialSync = "full" | "skip" | "latest" | (string & {}) | Date;

/** A destination database that receives replicated documents. */
export type ReplicationDestination = {
    /** Unique identifier — used as the `_replication_` state key (required). */
    id: string;
    /** MongoDB connection string (required). */
    uri: string;
    /** Database name override — defaults to the name in the URI. */
    name?: string;
    /** Extra MongoDB client options (pool size, timeouts…). */
    options?: MongoClientOptions;
    /** Restrict replication to these collection slugs (default: all enabled). */
    collections?: string[];
    /** Turn this destination off without removing it. */
    enabled?: boolean;
};

/**
 * Framework (internal) collections that replication covers **by default**.
 *
 * The name is the collection name without its underscores: `_audit_` → `'audit'`,
 * `_workflows_` → `'workflows'`, `_locks_` → `'locks'`, `_replication_` →
 * `'replication'`, `_vars_` → `'vars'`, `_memories_` → `'memory'`.
 *
 * Every one of them is left out with `replication.exclude: ['audit', …]`.
 */
export type ReplicationMetaName = 'audit' | 'workflows' | 'locks' | 'replication' | 'vars' | 'memory';

/** Per-tenant replication configuration (source → destination, one-way). */
export type ReplicationConfig = {
    /** Enable/disable replication for this scope (default: true when `destinations` is non-empty). */
    enabled?: boolean;
    /**
     * Date key of a collection (default: `'updatedAt'`) — the order the **initial
     * backfill** reads the source in, and the field `replication.seed()` resolves
     * `'latest'` from. It is not a change-detection key: the change stream carries
     * every write and delete on its own.
     */
    key?: string;
    /** Documents transferred per batch — backfill batch (default: 1000). */
    batchSize?: number;
    /** Run a first replication right after boot (default: true). */
    runOnBoot?: boolean;
    /**
     * How the initial synchronization starts when no `_replication_` state exists
     * yet (default: `'full'`). Use `'skip'` or `'latest'` to avoid the full
     * backfill when the destination is already pre-loaded (e.g. via `mongorestore`).
     */
    initialSync?: ReplicationInitialSync;
    /**
     * Framework collections to **leave out** of replication. All of them are
     * replicated by default (`audit`, `workflows`, `locks`, `replication`,
     * `vars`) — excluding one is what you opt out of.
     *
     * ```ts
     * replication: { exclude: ['locks', 'replication'] }
     * ```
     *
     * ⚠️ `vars` covers *every* namespace of `_vars_`, including the ones that
     * never declared `replication: { enabled: true }`; a namespace can still opt
     * out with `replication: { enabled: false }`, but this list wins over it.
     */
    exclude?: ReplicationMetaName[];
    /** Destination databases (required). */
    destinations: ReplicationDestination[];
};

/** Per-collection opt-in replication. */
export type CollectionReplicationConfig = {
    /** Opt this collection into replication (required). */
    enabled: boolean;
    /** Date key override — defaults to `replication.key`. */
    key?: string;
    /** Initial sync override — defaults to `replication.initialSync`. */
    initialSync?: ReplicationInitialSync;
};

export type ReplicationStatus = "idle" | "running" | "success" | "watching" | "error";

/** Position of the last backfilled document — `value` is the backfill key, `id` the tie-breaker. */
export type ReplicationCursor = {
    value: Date | number | string | null;
    id: any;
};

export type ReplicationStats = {
    inserted: number;
    updated: number;
    deleted: number;
    failed: number;
    batches: number;
    durationMs: number;
};

/** State document persisted in `_replication_`, one per (tenant, destination, collection). */
export type ReplicationState = {
    _id: string;
    type: "state";
    tenant: string;
    destination: string;
    collection: string;
    key: string;
    /** Backfill position — where a `replication.now()` / cold-start pass resumes. */
    cursor: ReplicationCursor;
    /**
     * Change-stream position — the oplog resume token of the last applied event.
     * This is the real position: no date key, no tie-breaker, and it survives
     * inserts/updates/deletes alike. Absent until the stream has applied one event.
     */
    resumeToken?: any;
    status: ReplicationStatus;
    /**
     * `true` once the initial backfill pass finished. A failed backfill leaves it
     * `false`: the watcher then keeps retrying the backfill (resuming from `cursor`)
     * instead of opening the stream beside it and leaving a permanent hole.
     */
    backfillDone?: boolean;
    lastRunAt: Date | null;
    lastError: string | null;
    /** Cluster time of the last change-stream event applied (null until the first). */
    lastEventAt?: Date | null;
    /** `Date.now() - lastEventAt` sampled at the last state flush — the stream lag. */
    lagMs?: number | null;
    stats: ReplicationStats;
    /** PID of the process that ran this replication (`reusePort` / forked workers) */
    pid?: number;
    /** Hostname of that process — a PID is only meaningful on its own host */
    hostname?: string;
    createdAt?: Date;
    updatedAt: Date;
};

/** Scope of a `replication.reset()` call. */
export type ReplicationResetOptions = {
    /** Only reset this destination id (default: every destination). */
    destination?: string;
    /** Only reset this collection slug (default: every replicated collection). */
    collection?: string;
};

/** Result of a `replication.reset()` call. */
export type ReplicationResetResult = {
    tenant: string;
    /** State documents deleted (one per destination + collection). */
    state: number;
};

/**
 * Where to (re)start replication from — accepted by `replication.seed()`.
 * - `"now"` — start from now (same as `initialSync: 'skip'`)
 * - `"latest"` — start from the latest `key` in the source
 * - ISO string / `Date` — start from this date
 */
export type ReplicationSeedValue = "now" | "latest" | (string & {}) | Date;

/** Scope of a `replication.seed()` call. */
export type ReplicationSeedOptions = {
    /** Only seed this destination id (default: every destination). */
    destination?: string;
    /** Only seed this collection slug (default: every replicated collection). */
    collection?: string;
    /** Optional `_id` tie-breaker for the cursor. */
    id?: any;
};

/** Result of a `replication.seed()` call. */
export type ReplicationSeedResult = {
    tenant: string;
    /** State documents written (one per destination + collection). */
    seeded: number;
};

/** Shape of the `replication` namespace exported by the package (multi-tenant). */
export type ReplicationApi = {
    start: () => Promise<void>;
    stop: () => Promise<void>;
    now: (tenantId?: string) => Promise<ReplicationRunResult[]>;
    state: (tenantId: string, destinationId?: string, collection?: string) => Promise<ReplicationState[]>;
    reset: (tenantId: string, opts?: ReplicationResetOptions) => Promise<ReplicationResetResult>;
    seed: (tenantId: string, value: ReplicationSeedValue, opts?: ReplicationSeedOptions) => Promise<ReplicationSeedResult>;
};

/**
 * Tenant-scoped replication API — like `rest`, the tenant is implicit. This is
 * the `replication` passed to lifecycle hooks. Engine control (`start`/`stop`)
 * stays on the global `ReplicationApi`.
 */
export type TenantReplicationApi = {
    now: () => Promise<ReplicationRunResult[]>;
    state: (destinationId?: string, collection?: string) => Promise<ReplicationState[]>;
    reset: (opts?: ReplicationResetOptions) => Promise<ReplicationResetResult>;
    seed: (value: ReplicationSeedValue, opts?: ReplicationSeedOptions) => Promise<ReplicationSeedResult>;
};

/** Outcome of a single (tenant, destination, collection) replication. */
export type ReplicationRunResult = {
    tenant: string;
    destination: string;
    collection: string;
    inserted: number;
    updated: number;
    deleted: number;
    failed: number;
    batches: number;
    durationMs: number;
    error?: string;
};
