import { Glob } from "bun";
import path from "path";
import fs from "fs/promises";
import os from "node:os";
import { cfg } from "../server/config";
import { logger } from "../utils/logger";
import { useRest } from "../database/rest";
import { createApi } from "./api";
import { createAgents } from "./agents";
import { importDefinition } from "./load";
import { AppError } from "./error";
import type { Tenant } from "../types/tenant";
import type {
    MigrationConfig,
    MigrationContext,
    MigrationRunOptions,
    MigrationRunResult,
    MigrationRollbackOptions,
    MigrationRollbackResult,
    MigrationStatus,
} from "../types/migration";

/**
 * Migrations — `{tenant.dir}/migrations/**\/*.migration.ts`.
 *
 * A declarative schema covers what can be expressed as a field; a migration
 * covers what must be **done to existing documents**: rename a field, backfill a
 * value, repair a batch. Each migration is a named file with `up` / `down`.
 *
 * - `_migrations_` (one row per applied migration, per tenant) answers "is this
 *   already applied here?" — a migration runs **once**;
 * - a **checksum** of the file is stored with the row: editing an applied
 *   migration is a `MIGRATION_MODIFIED` refusal, not a silent divergence;
 * - the run holds a Mongo lock (`_locks_`, via `rest.lock()`), so two processes
 *   booting together never apply the same migration twice;
 * - `up` / `down` run inside a transaction when the server is a replica set
 *   (a migration that throws halfway leaves nothing behind);
 * - each tenant has its own `_migrations_` — the run walks the tenants.
 */

const DEFAULT_COLLECTION = "_migrations_";
const DEFAULT_LOCK_TTL_MS = 60_000;
const LOCK_NAME = "migrations";
const NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;

type Entry = { tenant: Tenant; migration: MigrationConfig };

/** Declared migrations, keyed `${tenant}:${name}`. */
const registry = new Map<string, Entry>();
/** `_migrations_` collection name for a tenant. */
const collectionName = () => cfg.server.migrations?.collection ?? DEFAULT_COLLECTION;
const lockTtl = () => cfg.server.migrations?.lockTtlMs ?? DEFAULT_LOCK_TTL_MS;

function tenantOf(tenantId: string): Tenant | null {
    return cfg.tenants?.find((t) => t.id === tenantId) ?? null;
}

function dbOf(tenantId: string) {
    return tenantOf(tenantId)?.database?.db ?? null;
}

/**
 * Discover `{tenant.dir}/migrations/**\/*.migration.ts` for every tenant. Files are
 * read in name order; a broken file is logged and skipped — never hides the others.
 */
async function syncMigrations(): Promise<void> {
    registry.clear();

    for (const tenant of cfg.tenants ?? []) {
        const dir = path.join(process.cwd(), tenant.dir, "migrations");
        try {
            if (!(await fs.exists(dir)) || !(await fs.stat(dir)).isDirectory()) continue;

            const files: string[] = [];
            const glob = new Glob(path.join(dir, "**/*.migration.ts"));
            for await (const file of glob.scan(".")) files.push(file);
            files.sort();

            for (const file of files) {
                try {
                    const module = await importDefinition(file, "Migration");
                    const migration: MigrationConfig | undefined = module?.default;
                    if (!migration?._isMigration_) continue;

                    const name = String(migration.name ?? "").trim();
                    if (!NAME_PATTERN.test(name)) {
                        logger.error(`migrations: '${file}' has an invalid name '${name}' — skipped`, { tenant: tenant.id });
                        continue;
                    }
                    if (typeof migration.up !== "function") {
                        logger.error(`migrations: '${name}' has no up() — skipped`, { tenant: tenant.id });
                        continue;
                    }
                    if (migration.down !== undefined && typeof migration.down !== "function") {
                        logger.error(`migrations: '${name}' has a down that is not a function — skipped`, { tenant: tenant.id });
                        continue;
                    }
                    if (migration.enabled === false) continue;

                    const key = `${tenant.id}:${name}`;
                    if (registry.has(key)) {
                        logger.warn(`Duplicate migration '${name}' for tenant '${tenant.id}' — '${file}' replaces the previous definition`);
                    }
                    registry.set(key, {
                        tenant,
                        migration: { ...migration, name, _tenant_: tenant.id, _file_: file },
                    });
                } catch (err: any) {
                    logger.error(`migrations: failed to load '${file}'`, { tenant: tenant.id, error: err?.message });
                }
            }
        } catch (err: any) {
            logger.error(`migrations: failed to scan '${dir}'`, { tenant: tenant.id, error: err?.message });
        }
    }
}

/** Declared migrations of a tenant, sorted by name (= applied in that order). */
function listMigrations(tenantId: string): MigrationConfig[] {
    return [...registry.values()]
        .filter((e) => e.tenant.id === tenantId)
        .map((e) => e.migration)
        .sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Fingerprint of the migration's code — `up` and `down` source. Applied and then
 * edited? The fingerprint no longer matches and the run refuses (`MIGRATION_MODIFIED`)
 * instead of letting two environments diverge silently.
 */
function checksumOf(migration: MigrationConfig): string {
    const source = `${migration.name}\n${migration.up.toString()}\n${migration.down ? migration.down.toString() : ""}`;
    return new Bun.CryptoHasher("sha256").update(source).digest("hex");
}

/** Resolve the tenants a call targets — all when omitted, `MIGRATION_TENANT_NOT_FOUND` otherwise. */
function targetTenants(tenant?: string | string[]): Tenant[] {
    const all = cfg.tenants ?? [];
    if (!tenant) return all;
    const ids = (Array.isArray(tenant) ? tenant : [tenant]).map((id) => String(id).trim()).filter(Boolean);
    if (!ids.length) return all;
    const out: Tenant[] = [];
    for (const id of ids) {
        const found = all.find((t) => t.id === id);
        if (!found) {
            throw new AppError(`Unknown tenant '${id}'`, { status: 400, code: "MIGRATION_TENANT_NOT_FOUND" });
        }
        out.push(found);
    }
    return out;
}

type AppliedRow = {
    _id: string;
    checksum?: string;
    appliedAt?: Date;
    durationMs?: number;
    tenant?: string;
};

/** The tenant's database, or `MIGRATION_NO_DATABASE` — a migration has nothing to do without one. */
function requireDb(tenant: Tenant) {
    const db = tenant.database?.db;
    if (!db) throw new AppError(`Tenant '${tenant.id}' has no database`, { status: 500, code: "MIGRATION_NO_DATABASE" });
    return db;
}

async function readApplied(tenant: Tenant): Promise<Map<string, AppliedRow>> {
    const db = requireDb(tenant);
    const rows = await db.collection(collectionName()).find({}).toArray();
    const map = new Map<string, AppliedRow>();
    for (const row of rows as any[]) map.set(String(row._id), row as AppliedRow);
    return map;
}

/**
 * Applied migrations whose **file changed** since (`up`/`down` edited after the
 * fact). A missing checksum (`undefined`) is an old row written before the
 * fingerprint existed — not a divergence.
 */
function modifiedApplied(list: MigrationConfig[], applied: Map<string, AppliedRow>): string[] {
    const modified: string[] = [];
    for (const migration of list) {
        const row = applied.get(migration.name);
        if (!row) continue;
        if (row.checksum && row.checksum !== checksumOf(migration)) modified.push(migration.name);
    }
    return modified;
}

function assertNotModified(tenant: Tenant, list: MigrationConfig[], applied: Map<string, AppliedRow>): void {
    const modified = modifiedApplied(list, applied);
    if (!modified.length) return;
    throw new AppError(
        `[${tenant.id}] migration(s) modified after being applied: ${modified.join(", ")} — an applied migration is history, write a new one`,
        { status: 409, code: "MIGRATION_MODIFIED" },
    );
}

/** Where every declared migration of a tenant stands. */
async function tenantStatus(tenant: Tenant): Promise<MigrationStatus[]> {
    const list = listMigrations(tenant.id);
    const applied = await readApplied(tenant);
    const modified = new Set(modifiedApplied(list, applied));

    return list.map((migration) => {
        const row = applied.get(migration.name);
        return {
            name: migration.name,
            state: row ? "applied" : "pending",
            ...(row?.appliedAt ? { appliedAt: new Date(row.appliedAt).toISOString() } : {}),
            ...(row?.durationMs !== undefined ? { durationMs: row.durationMs } : {}),
            ...(row && modified.has(migration.name) ? { modified: true } : {}),
            hasDown: typeof migration.down === "function",
        };
    });
}

/** Status of every tenant (or of the given one / ones). */
async function migrationStatus(options: { tenant?: string | string[] } = {}): Promise<Array<{ tenant: string; migrations: MigrationStatus[] }>> {
    const tenants = targetTenants(options.tenant);
    const out: Array<{ tenant: string; migrations: MigrationStatus[] }> = [];
    for (const tenant of tenants) out.push({ tenant: tenant.id, migrations: await tenantStatus(tenant) });
    return out;
}

/** Pending migration names of a tenant. */
async function pendingMigrations(tenantId: string): Promise<string[]> {
    const tenant = tenantOf(tenantId);
    if (!tenant) return [];
    const applied = await readApplied(tenant);
    return listMigrations(tenantId).filter((m) => !applied.has(m.name)).map((m) => m.name);
}

/**
 * Does this server support transactions? `hello.setName` (replica set) or a
 * mongos (`msg: isdbgrid`). Cached per tenant — the answer cannot change while
 * a process runs.
 */
const transactionSupport = new Map<string, boolean>();
async function supportsTransactions(tenant: Tenant): Promise<boolean> {
    const cached = transactionSupport.get(tenant.id);
    if (cached !== undefined) return cached;
    let supported = false;
    try {
        const hello: any = await requireDb(tenant).admin().command({ hello: 1 });
        supported = Boolean(hello?.setName) || hello?.msg === "isdbgrid";
    } catch {
        supported = false;
    }
    transactionSupport.set(tenant.id, supported);
    return supported;
}

/** Build the context a migration receives (tenant-scoped, like a lifecycle hook). */
function buildContext(tenant: Tenant, rest: InstanceType<typeof useRest>, name: string): MigrationContext {
    return {
        tenant,
        rest,
        api: createApi(rest),
        agents: createAgents(tenant.id, rest),
        logger,
        name,
    } as MigrationContext;
}

/** Acquire the `migrations` lock, waiting a little for a concurrent run to finish. */
async function lockMigrations(rest: InstanceType<typeof useRest>, ttlMs: number): Promise<void> {
    const deadline = Date.now() + Math.min(ttlMs, 30_000);
    for (;;) {
        try {
            await rest.lock(LOCK_NAME, ttlMs);
            return;
        } catch (err: any) {
            if (err?.code !== "LOCK_ACQUISITION_FAILED" || Date.now() >= deadline) {
                if (err?.code === "LOCK_ACQUISITION_FAILED") {
                    throw new AppError("Another migration run is in progress", { status: 409, code: "MIGRATION_LOCKED" });
                }
                throw err;
            }
            await Bun.sleep(150);
        }
    }
}

/**
 * Run one migration's handler — inside a transaction when asked for and the
 * server supports it. The transaction uses the **same `rest`** the handler
 * receives, so its `rest.updateMany(...)` calls join it; a handler that writes
 * through `rest.db` directly is not transactional (use `rest` methods).
 */
async function executeStep(
    tenant: Tenant,
    rest: InstanceType<typeof useRest>,
    migration: MigrationConfig,
    direction: "up" | "down",
): Promise<number> {
    const handler = direction === "up" ? migration.up : migration.down;
    if (typeof handler !== "function") {
        throw new AppError(`[${tenant.id}] migration '${migration.name}' has no ${direction}()`, {
            status: 400,
            code: "MIGRATION_IRREVERSIBLE",
        });
    }

    const ctx = buildContext(tenant, rest, migration.name);
    const wantsTransaction = migration.transaction !== false;
    const useTransaction = wantsTransaction && (await supportsTransactions(tenant));

    const start = performance.now();
    if (useTransaction) {
        rest.startTransaction();
        try {
            await handler(ctx);
            await rest.commitTransaction();
        } catch (err) {
            await rest.abortTransaction().catch(() => {});
            throw err;
        }
    } else {
        await handler(ctx);
    }
    return Math.round(performance.now() - start);
}

async function insertApplied(tenant: Tenant, migration: MigrationConfig, durationMs: number): Promise<void> {
    const db = requireDb(tenant);
    await db.collection(collectionName()).updateOne(
        { _id: migration.name as any },
        {
            $set: {
                tenant: tenant.id,
                checksum: checksumOf(migration),
                appliedAt: new Date(),
                durationMs,
                pid: process.pid,
                hostname: os.hostname(),
            },
        },
        { upsert: true },
    );
}

/**
 * Apply the pending migrations — every tenant, or the ones asked for.
 *
 * - `dryRun: true` → returns the plan, touches nothing;
 * - `to` → stops after that migration (inclusive);
 * - a throwing migration stops the run (the tenant is left with what was
 *   applied before it), and the error propagates.
 */
async function runMigrations(options: MigrationRunOptions = {}): Promise<MigrationRunResult[]> {
    const tenants = targetTenants(options.tenant);
    const dryRun = options.dryRun === true;
    const results: MigrationRunResult[] = [];

    for (const tenant of tenants) {
        const list = listMigrations(tenant.id);
        const applied = await readApplied(tenant);
        assertNotModified(tenant, list, applied);

        const pending = list.filter((m) => !applied.has(m.name));
        const to = options.to ? String(options.to) : undefined;
        const planned = to ? pending.filter((m) => m.name.localeCompare(to) <= 0) : pending;

        const result: MigrationRunResult = {
            tenant: tenant.id,
            applied: [],
            plan: planned.map((m) => m.name),
            pending: pending.map((m) => m.name),
            dryRun,
        };
        results.push(result);
        if (!planned.length || dryRun) continue;

        const rest = new useRest({ tenant_id: tenant.id });
        const ttl = options.lockTtlMs ?? lockTtl();
        await lockMigrations(rest, ttl);
        try {
            for (const migration of planned) {
                const durationMs = await executeStep(tenant, rest, migration, "up");
                await insertApplied(tenant, migration, durationMs);
                result.applied.push({ name: migration.name, durationMs });
                result.pending = result.pending.filter((name) => name !== migration.name);
                logger.file("migrations: applied", { tenant: tenant.id, name: migration.name, durationMs });
            }
        } finally {
            await rest.unlock(LOCK_NAME).catch(() => {});
        }
    }

    return results;
}

/**
 * Undo the last applied migration(s) — newest first. A migration without `down`
 * stops the rollback (`MIGRATION_IRREVERSIBLE`): pretending to roll back what
 * cannot be undone would be a lie.
 */
async function rollbackMigrations(options: MigrationRollbackOptions = {}): Promise<MigrationRollbackResult[]> {
    const tenants = targetTenants(options.tenant);
    const steps = Math.max(1, Math.floor(Number(options.steps ?? 1)));
    const results: MigrationRollbackResult[] = [];

    for (const tenant of tenants) {
        const list = listMigrations(tenant.id);
        const byName = new Map(list.map((m) => [m.name, m]));
        const applied = await readApplied(tenant);
        assertNotModified(tenant, list, applied);

        const done = [...applied.values()]
            .filter((row) => byName.has(String(row._id)))
            .sort((a, b) => String(b._id).localeCompare(String(a._id)))
            .slice(0, steps);

        const result: MigrationRollbackResult = { tenant: tenant.id, reverted: [] };
        results.push(result);
        if (!done.length) continue;

        const rest = new useRest({ tenant_id: tenant.id });
        const ttl = options.lockTtlMs ?? lockTtl();
        await lockMigrations(rest, ttl);
        try {
            for (const row of done) {
                const migration = byName.get(String(row._id))!;
                if (typeof migration.down !== "function") {
                    result.refused = migration.name;
                    throw new AppError(
                        `[${tenant.id}] migration '${migration.name}' has no down() — it cannot be rolled back`,
                        { status: 400, code: "MIGRATION_IRREVERSIBLE" },
                    );
                }
                const durationMs = await executeStep(tenant, rest, migration, "down");
                await requireDb(tenant).collection(collectionName()).deleteOne({ _id: migration.name as any });
                result.reverted.push({ name: migration.name, durationMs });
                logger.file("migrations: reverted", { tenant: tenant.id, name: migration.name, durationMs });
            }
        } finally {
            await rest.unlock(LOCK_NAME).catch(() => {});
        }
    }

    return results;
}

/**
 * Boot-time behaviour — `server.migrations.auto`:
 *
 * - `true` → the pending migrations are applied before the server listens (a
 *   failure aborts the boot, like a `beforeBoot` failure);
 * - `false` (default) → nothing is applied; a tenant with pending migrations is
 *   warned about so the operator knows to run `anteros migrate`.
 */
async function runBootMigrations(): Promise<void> {
    const auto = cfg.server.migrations?.auto === true;
    for (const tenant of cfg.tenants ?? []) {
        if (!tenant.database?.db) continue;
        try {
            if (auto) {
                const results = await runMigrations({ tenant: tenant.id });
                const applied = results[0]?.applied ?? [];
                if (applied.length) {
                    logger.info(`[${tenant.id}] migrations applied at boot: ${applied.map((a) => a.name).join(", ")}`);
                }
            } else {
                const pending = await pendingMigrations(tenant.id);
                if (pending.length) {
                    logger.file("warn", "migrations pending — run `anteros migrate`", {
                        tenant: tenant.id, pending: pending.length, names: pending,
                    });
                }
            }
        } catch (err: any) {
            logger.error(`[${tenant.id}] migrations failed at boot`, { error: err?.message, code: err?.code });
            throw err;
        }
    }
}

/** Test helper — forget the registry and the cached transaction capability. */
function resetMigrationState(): void {
    registry.clear();
    transactionSupport.clear();
}

/** The migrations API — what a script, a hook or a test calls (`migrations.run()`, …). */
const migrations = {
    sync: syncMigrations,
    list: listMigrations,
    status: migrationStatus,
    pending: pendingMigrations,
    run: runMigrations,
    rollback: rollbackMigrations,
};

export {
    migrations,
    DEFAULT_COLLECTION as MIGRATIONS_COLLECTION,
    syncMigrations,
    listMigrations,
    migrationStatus,
    pendingMigrations,
    runMigrations,
    rollbackMigrations,
    runBootMigrations,
    checksumOf,
    resetMigrationState,
};
