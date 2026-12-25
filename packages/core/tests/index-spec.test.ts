import { describe, it, expect, beforeAll, afterAll } from "bun:test";
import { formatConfig, cfg } from "../server/config";
import { syncTenants } from "../database/tenant";
import { syncCollections } from "../database/collection";

const TENANT = "idx-test";
const DIR = "packages/core/tests/fixtures/index-tenant";
const DB = "mongodb://localhost:27017/_DB_IDX_TEST";

// initializeOnDatabase is fire-and-forget inside syncCollections — wait until the
// indexes really exist in the database.
function variants(): any {
    const db = cfg.tenants?.[0]?.database?.db as any;
    return db.collection("variants");
}

async function listIndexes(): Promise<any[]> {
    return variants().listIndexes().toArray();
}

async function waitFor(predicate: (idxs: any[]) => boolean, label: string): Promise<any[]> {
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
        try {
            const idxs = await listIndexes();
            if (predicate(idxs)) return idxs;
        } catch {}
        await Bun.sleep(50);
    }
    throw new Error(`indexes not ready: ${label}`);
}

beforeAll(async () => {
    formatConfig({
        server: { port: 4000 },
        tenants: [{ id: TENANT, dir: DIR, database: { uri: DB } }],
    });
    await syncTenants();
    // An orphan that the purge (enabled on the collection) must drop; created
    // before the boot pass so it is in the "existing indexes" snapshot.
    await variants().createIndex({ orphanField: 1 }, { name: "orphanField_1" });
    await syncCollections();
});

afterAll(async () => {
    try { await variants().drop(); } catch {}
});

describe("index spec construction", () => {
    it("drops null/undefined options and coerces Mongo-style 1/0 booleans", async () => {
        const idxs = await waitFor((list) => list.some((i) => i.name === "name_1"), "name_1");

        // name: indexOptions.sparse = null → ignored (no sparse:null sent), index created
        const nameIdx = idxs.find((i) => i.name === "name_1");
        expect(nameIdx).toBeDefined();
        expect(nameIdx!.sparse).not.toBe(null);
        expect(nameIdx!.sparse).not.toBe(true); // false / undefined — never null

        // sku: unique: 1 (Mongo-style) → a real unique index
        const skuIdx = idxs.find((i) => i.name === "sku_1");
        expect(skuIdx).toBeDefined();
        expect(skuIdx!.unique).toBe(true);
    });

    it("creates declared compound and unique indexes", async () => {
        const idxs = await waitFor(
            (list) => list.some((i) => i.name === "name_1_price_-1") && list.some((i) => i.name === "sku_name_unique"),
            "declared indexes",
        );

        const compound = idxs.find((i) => i.name === "name_1_price_-1");
        expect(compound).toBeDefined();
        expect(compound!.key).toEqual({ name: 1, price: -1 });

        const unique = idxs.find((i) => i.name === "sku_name_unique");
        expect(unique).toBeDefined();
        expect(unique!.unique).toBe(true);
        expect(unique!.key).toEqual({ sku: 1, name: 1 });
    });

    it("purges an orphan index but keeps the framework's default index", async () => {
        const idxs = await waitFor((list) => !list.some((i) => i.name === "orphanField_1"), "orphan purge");

        expect(idxs.find((i) => i.name === "orphanField_1")).toBeUndefined();
        expect(idxs.find((i) => i.name === "createdAt_-1_updatedAt_-1")).toBeDefined();
        // Declared / field indexes survive the purge too
        expect(idxs.some((i) => i.name === "sku_name_unique")).toBe(true);
    });
});
