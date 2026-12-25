import type { useRest } from "../database/rest";
import type { Tenant } from "./tenant";
import type { logger } from "../utils/logger";
import type { Api } from "../lib/api";
import type { TenantAgents } from "./agent";

/**
 * Context handed to a migration's `up` / `down`. Everything is **tenant-scoped**,
 * like a lifecycle hook: `rest` already points at this migration's tenant.
 */
export type MigrationContext = {
    tenant: Tenant;
    rest: InstanceType<typeof useRest>;
    api: Api;
    agents: TenantAgents;
    logger: typeof logger;
    /** The migration's name (its id in `_migrations_`). */
    name: string;
};

/**
 * A migration — `{tenant.dir}/migrations/**\/*.migration.ts`.
 *
 * `up` moves the data forward (rename a field, backfill a value…), `down`
 * undoes it. `down` is **optional**: a migration without it is irreversible and
 * `rollback` refuses to undo it rather than lying.
 *
 * @example
 * ```ts
 * export default define.Migration({
 *   name: "2026_12_23_add_devise",
 *   up: ({ rest }) => rest.updateMany("produits", { devise: { $exists: false } }, { $set: { devise: "XOF" } }),
 *   down: ({ rest }) => rest.updateMany("produits", {}, { $unset: { devise: "" } }),
 * })
 * ```
 */
export type MigrationConfig = {
    /** Unique, ordered name — convention: `YYYY_MM_DD_slug`. */
    name: string;
    up: (ctx: MigrationContext) => Promise<any> | any;
    down?: (ctx: MigrationContext) => Promise<any> | any;
    /** Run `up` / `down` inside a MongoDB transaction (default: true when the server is a replica set). */
    transaction?: boolean;
    /** Off by default: a migration still loads in the registry but is never applied. */
    enabled?: boolean;
    _isMigration_?: boolean;
    /** Injected by the loader. */
    _tenant_?: string;
    /** Injected by the loader — the file it came from. */
    _file_?: string;
};

/** Where one migration stands for one tenant. */
export type MigrationState = "pending" | "applied";

export type MigrationStatus = {
    name: string;
    state: MigrationState;
    /** When it was applied (absent → pending). */
    appliedAt?: string;
    durationMs?: number;
    /** An applied migration whose file changed since (`up`/`down` edited after the fact). */
    modified?: boolean;
    hasDown: boolean;
};

export type MigrationRunOptions = {
    /** One tenant id, several, or all when omitted. */
    tenant?: string | string[];
    /** Show the plan without touching the data. */
    dryRun?: boolean;
    /** Stop after this migration (inclusive). */
    to?: string;
    /** Lock TTL in ms (default: `server.migrations.lockTtlMs`, 60 s). */
    lockTtlMs?: number;
};

export type MigrationApplied = { name: string; durationMs: number };

export type MigrationRunResult = {
    tenant: string;
    /** The migrations applied by this run (empty with `dryRun`). */
    applied: MigrationApplied[];
    /** What this run would apply (populated with `dryRun`). */
    plan: string[];
    /** Still pending once the run is over. */
    pending: string[];
    dryRun: boolean;
};

export type MigrationRollbackOptions = {
    tenant?: string | string[];
    /** How many migrations to undo (default 1). */
    steps?: number;
    lockTtlMs?: number;
};

export type MigrationRollbackResult = {
    tenant: string;
    /** The migrations undone (by this run). */
    reverted: Array<{ name: string; durationMs: number }>;
    /** The applied migration refused because it has no `down`. */
    refused?: string;
};

/** `server.migrations` — how the framework behaves at boot. */
export type MigrationsConfig = {
    /** Run the pending migrations during boot, before the server listens (default: false). */
    auto?: boolean;
    /** Collection holding the applied migrations (default `_migrations_`). */
    collection?: string;
    /** Lock TTL for a migration run, in ms (default 60 000). */
    lockTtlMs?: number;
};
