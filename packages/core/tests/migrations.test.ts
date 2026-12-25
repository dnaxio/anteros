import { describe, it, expect, beforeAll, afterAll, beforeEach } from "bun:test";
import { formatConfig, cfg } from "../server/config";
import { syncTenants } from "../database/tenant";
import { useRest } from "../database/rest";
import {
    syncMigrations,
    listMigrations,
    migrationStatus,
    pendingMigrations,
    runMigrations,
    rollbackMigrations,
    runBootMigrations,
    resetMigrationState,
} from "../lib/migrations";
import { parseMigrateRequest } from "../lib/migrateCli";

/**
 * Migrations — `{tenant.dir}/migrations/**\/*.migration.ts`.
 *
 * A migration runs once per tenant (`_migrations_`), in name order, under a
 * Mongo lock; its checksum refuses an edited migration; `down` undoes it and a
 * migration without `down` is irreversible (rollback refuses).
 */

const TA = "mig-a";
const TB = "mig-b";
const DA = "mongodb://localhost:27017/_MIG_A_TEST";
const DB = "mongodb://localhost:27017/_MIG_B_TEST";
const DIR = "packages/core/tests/fixtures/migrations-tenant";

let restA: InstanceType<typeof useRest>;
let restB: InstanceType<typeof useRest>;

function itemsFor(tenant: string) {
    return {
        _tenant_: tenant,
        slug: "items",
        fields: [
            { name: "tag", type: "string" },
            { name: "bumped", type: "boolean" },
            { name: "currency", type: "string" },
            { name: "legacy", type: "string" },
        ],
        api: { access: { "*": true } },
    };
}

async function seed(rest: InstanceType<typeof useRest>) {
    await rest.db.collection("items").deleteMany({});
    await rest.db.collection("items").insertMany([
        { name: "a", legacy: "old" } as any,
        { name: "b", legacy: "old" } as any,
    ]);
}

beforeAll(async () => {
    formatConfig({
        server: { port: 4000, jwt: { secret: "m".repeat(40) }, rateLimit: { enabled: false } },
        tenants: [
            { id: TA, dir: DIR, database: { uri: DA } },
            { id: TB, dir: DIR, database: { uri: DB } },
        ],
    });
    await syncTenants();
    (cfg as any).collections = [itemsFor(TA), itemsFor(TB)];
    restA = new useRest({ internal: false, tenant_id: TA });
    restB = new useRest({ internal: false, tenant_id: TB });
    await restA.db.dropDatabase().catch(() => {});
    await restB.db.dropDatabase().catch(() => {});
    await syncMigrations();
});

afterAll(async () => {
    try { await restA.db.dropDatabase(); } catch {}
    try { await restB.db.dropDatabase(); } catch {}
    (cfg.server as any).migrations = undefined;
});

beforeEach(async () => {
    await restA.db.dropDatabase().catch(() => {});
    await restB.db.dropDatabase().catch(() => {});
    await seed(restA);
    await seed(restB);
    (cfg.server as any).migrations = undefined;
    resetMigrationState();
    await syncMigrations();
});

describe("migrations — loader", () => {
    it("loads the migration files in name order and skips a disabled one", () => {
        expect(listMigrations(TA).map((m) => m.name)).toEqual([
            "2026_01_01_add_tag",
            "2026_01_02_bump_count",
            "2026_01_03_drop_legacy",
            "2026_01_04_add_currency",
        ]);
        expect(listMigrations(TB).length).toBe(4);
    });
});

describe("migrations — run", () => {
    it("lists everything pending before any run", async () => {
        const status = await migrationStatus({ tenant: TA });
        expect(status[0]!.migrations.every((m) => m.state === "pending")).toBe(true);
        expect(await pendingMigrations(TA)).toEqual([
            "2026_01_01_add_tag",
            "2026_01_02_bump_count",
            "2026_01_03_drop_legacy",
            "2026_01_04_add_currency",
        ]);
    });

    it("`dryRun` returns the plan and applies nothing", async () => {
        const [result] = await runMigrations({ tenant: TA, dryRun: true });
        expect(result!.dryRun).toBe(true);
        expect(result!.plan).toEqual([
            "2026_01_01_add_tag",
            "2026_01_02_bump_count",
            "2026_01_03_drop_legacy",
            "2026_01_04_add_currency",
        ]);
        expect(result!.applied).toEqual([]);
        expect(await pendingMigrations(TA)).toHaveLength(4);

        const doc: any = await restA.db.collection("items").findOne({ name: "a" });
        expect(doc.tag).toBeUndefined();
        expect(doc.currency).toBeUndefined();
    });

    it("applies every migration in order and records each in `_migrations_`", async () => {
        const [result] = await runMigrations({ tenant: TA });
        expect(result!.applied.map((a) => a.name)).toEqual([
            "2026_01_01_add_tag",
            "2026_01_02_bump_count",
            "2026_01_03_drop_legacy",
            "2026_01_04_add_currency",
        ]);
        expect(await pendingMigrations(TA)).toEqual([]);

        const doc: any = await restA.db.collection("items").findOne({ name: "a" });
        expect(doc.tag).toBe("v1");
        expect(doc.bumped).toBe(true);
        expect(doc.legacy).toBeUndefined(); // unset by the 3rd migration
        expect(doc.currency).toBe("XOF");

        const rows: any[] = await restA.db.collection("_migrations_").find({}).toArray();
        expect(rows.map((r) => String(r._id)).sort()).toEqual([
            "2026_01_01_add_tag",
            "2026_01_02_bump_count",
            "2026_01_03_drop_legacy",
            "2026_01_04_add_currency",
        ]);
        const row = rows.find((r) => r._id === "2026_01_01_add_tag");
        expect(row.tenant).toBe(TA);
        expect(typeof row.checksum).toBe("string");
        expect(typeof row.durationMs).toBe("number");
        expect(row.appliedAt).toBeInstanceOf(Date);
    });

    it("runs a migration only once — a second run applies nothing", async () => {
        await runMigrations({ tenant: TA });
        const [second] = await runMigrations({ tenant: TA });
        expect(second!.applied).toEqual([]);
        expect(second!.plan).toEqual([]);
    });

    it("`to` stops after the named migration", async () => {
        const [result] = await runMigrations({ tenant: TA, to: "2026_01_02_bump_count" });
        expect(result!.applied.map((a) => a.name)).toEqual(["2026_01_01_add_tag", "2026_01_02_bump_count"]);
        expect(result!.pending).toEqual(["2026_01_03_drop_legacy", "2026_01_04_add_currency"]);

        const doc: any = await restA.db.collection("items").findOne({ name: "a" });
        expect(doc.bumped).toBe(true);
        expect(doc.currency).toBeUndefined();
    });

    it("walks the tenants — one `_migrations_` each", async () => {
        const results = await runMigrations();
        expect(results.map((r) => r.tenant)).toEqual([TA, TB]);
        expect(results.every((r) => r.applied.length === 4)).toBe(true);
        expect(await restA.db.collection("_migrations_").countDocuments({})).toBe(4);
        expect(await restB.db.collection("_migrations_").countDocuments({})).toBe(4);
    });

    it("restricts the run with `tenant` and refuses an unknown tenant", async () => {
        await runMigrations({ tenant: TB });
        expect(await pendingMigrations(TA)).toHaveLength(4);
        expect(await pendingMigrations(TB)).toHaveLength(0);

        await expect(runMigrations({ tenant: "nope" })).rejects.toMatchObject({ code: "MIGRATION_TENANT_NOT_FOUND" });
    });
});

describe("migrations — checksum, lock, rollback", () => {
    it("refuses a migration whose checksum changed after it was applied", async () => {
        await runMigrations({ tenant: TA, to: "2026_01_01_add_tag" });
        await restA.db.collection("_migrations_").updateOne(
            { _id: "2026_01_01_add_tag" as any },
            { $set: { checksum: "deadbeef" } },
        );

        await expect(runMigrations({ tenant: TA })).rejects.toMatchObject({ code: "MIGRATION_MODIFIED" });
        const status = await migrationStatus({ tenant: TA });
        expect(status[0]!.migrations.find((m) => m.name === "2026_01_01_add_tag")!.modified).toBe(true);
    });

    it("refuses to start while another run holds the lock", async () => {
        const holder = new useRest({ internal: false, tenant_id: TA });
        await holder.lock("migrations", 5_000);
        try {
            await expect(runMigrations({ tenant: TA, lockTtlMs: 300 })).rejects.toMatchObject({ code: "MIGRATION_LOCKED" });
        } finally {
            await holder.unlock("migrations").catch(() => {});
        }
        // released → the run goes through
        const [result] = await runMigrations({ tenant: TA });
        expect(result!.applied).toHaveLength(4);
    });

    it("rolls back the last applied migration with its `down`", async () => {
        await runMigrations({ tenant: TA });
        const [result] = await rollbackMigrations({ tenant: TA });

        expect(result!.reverted.map((r) => r.name)).toEqual(["2026_01_04_add_currency"]);
        const doc: any = await restA.db.collection("items").findOne({ name: "a" });
        expect(doc.currency).toBeUndefined();
        expect(doc.tag).toBe("v1");

        const rows = await restA.db.collection("_migrations_").find({}).toArray();
        expect(rows.map((r: any) => String(r._id))).not.toContain("2026_01_04_add_currency");

        // re-running applies it again (the row is gone)
        const [again] = await runMigrations({ tenant: TA });
        expect(again!.applied.map((a) => a.name)).toEqual(["2026_01_04_add_currency"]);
    });

    it("`steps` undoes several migrations, newest first", async () => {
        await runMigrations({ tenant: TA, to: "2026_01_02_bump_count" });
        const [result] = await rollbackMigrations({ tenant: TA, steps: 2 });
        expect(result!.reverted.map((r) => r.name)).toEqual(["2026_01_02_bump_count", "2026_01_01_add_tag"]);

        const doc: any = await restA.db.collection("items").findOne({ name: "a" });
        expect(doc.tag).toBeUndefined();
        expect(doc.bumped).toBeUndefined();
    });

    it("refuses to roll back a migration without `down` — MIGRATION_IRREVERSIBLE", async () => {
        await runMigrations({ tenant: TA });
        await rollbackMigrations({ tenant: TA }); // undo 04 (reversible)
        await expect(rollbackMigrations({ tenant: TA })).rejects.toMatchObject({ code: "MIGRATION_IRREVERSIBLE" });

        // the row is still there: nothing was deleted for the refused migration
        const row = await restA.db.collection("_migrations_").findOne({ _id: "2026_01_03_drop_legacy" as any });
        expect(row).not.toBeNull();
    });

    it("nothing to roll back → an empty result, no error", async () => {
        const [result] = await rollbackMigrations({ tenant: TA });
        expect(result!.reverted).toEqual([]);
    });
});

describe("migrations — boot (`server.migrations.auto`)", () => {
    it("applies nothing by default (pending stays pending)", async () => {
        await runBootMigrations();
        expect(await pendingMigrations(TA)).toHaveLength(4);
    });

    it("`auto: true` applies the pending migrations at boot", async () => {
        (cfg.server as any).migrations = { auto: true };
        await runBootMigrations();
        expect(await pendingMigrations(TA)).toHaveLength(0);
        expect(await pendingMigrations(TB)).toHaveLength(0);

        const doc: any = await restB.db.collection("items").findOne({ name: "b" });
        expect(doc.currency).toBe("XOF");
    });
});

describe("migrations — CLI flags", () => {
    it("reads the --migrate* flags and their options", () => {
        expect(parseMigrateRequest(["bun", "index.ts"])).toBeNull();
        expect(parseMigrateRequest(["bun", "index.ts", "--migrate"])).toMatchObject({ action: "run", dryRun: false });
        expect(parseMigrateRequest(["bun", "index.ts", "--migrate", "--dry", "--to", "2026_01_02_x"])).toMatchObject({
            action: "run", dryRun: true, to: "2026_01_02_x",
        });
        expect(parseMigrateRequest(["bun", "index.ts", "--migrate-status"])).toMatchObject({ action: "status" });
        expect(parseMigrateRequest(["bun", "index.ts", "--migrate-rollback", "--steps=2"])).toMatchObject({
            action: "rollback", steps: 2,
        });
    });

    it("collects the tenants (repeated or comma-separated)", () => {
        const tenants = (...argv: string[]) => parseMigrateRequest(["bun", "index.ts", "--migrate", ...argv])?.tenants;
        expect(tenants("--tenant", "v1")).toEqual(["v1"]);
        expect(tenants("--tenant", "v1,v2")).toEqual(["v1", "v2"]);
        expect(tenants("--tenant", "v1", "--tenant", "v2")).toEqual(["v1", "v2"]);
        expect(tenants()).toBeUndefined();
    });
});
