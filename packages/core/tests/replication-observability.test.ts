/**
 * Replication — what the state and `/metrics` tell you.
 *
 *  - `backfillDone` is set once the initial backfill finished;
 *  - `stats.updated` counts stream updates (not just backfill ones);
 *  - `lastEventAt` / `lagMs` record the stream position in time;
 *  - `replicationMetrics()` exposes the same lag without a DB round-trip.
 */
import { describe, it, expect, beforeAll, afterAll } from "bun:test";
import { MongoClient } from "mongodb";
import { useRest } from "../database/rest";
import { formatConfig, cfg } from "../server/config";
import { syncTenants } from "../database/tenant";
import { syncCollections } from "../database/collection";
import {
    startReplication,
    stopReplication,
    getReplicationState,
    replicationMetrics,
} from "../database/replication";

const TENANT = "rep-obs";
const DIR = "packages/core/tests/fixtures/replication-meta";
const SRC = "mongodb://localhost:27017/_OBS_SRC";
const DST = "mongodb://localhost:27017/_OBS_DST";
const DEST_ID = "backup";

let rest: InstanceType<typeof useRest>;
let src: MongoClient;
let dest: MongoClient;

/** Poll `check` until it holds — a change stream is asynchronous by nature. */
async function waitFor(check: () => Promise<boolean>, timeout = 10_000, step = 100): Promise<boolean> {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
        if (await check()) return true;
        await Bun.sleep(step);
    }
    return false;
}

beforeAll(async () => {
    formatConfig({
        server: { port: 4000 },
        tenants: [{
            id: TENANT,
            dir: DIR,
            database: { uri: SRC },
            replication: { runOnBoot: false, destinations: [{ id: DEST_ID, uri: DST }] },
        }],
    });

    await syncTenants();
    await syncCollections();
    await startReplication();

    rest = new useRest({ tenant_id: TENANT });
    src = new MongoClient(SRC, { serverSelectionTimeoutMS: 3000 });
    dest = new MongoClient(DST, { serverSelectionTimeoutMS: 3000 });
    await Promise.all([src.connect(), dest.connect()]);
});

afterAll(async () => {
    await stopReplication();
    for (const uri of [SRC, DST]) {
        try {
            const client = new MongoClient(uri);
            await client.connect();
            await client.db().dropDatabase();
            await client.close();
        } catch (_) {}
    }
    cfg.agents = [];
    cfg.agentMemories = [];
    try { await src.close(); } catch (_) {}
    try { await dest.close(); } catch (_) {}
});

describe("replication — state and metrics", () => {
    it("marks the backfill done once the collection is watched", async () => {
        const marker = `obs-backfill-${crypto.randomUUID()}`;
        await rest.insertOne("orders", { title: marker });

        expect(await waitFor(async () => Boolean(await dest.db().collection("orders").findOne({ title: marker })))).toBe(true);
        expect(await waitFor(async () => {
            const [state] = await getReplicationState(TENANT, DEST_ID, "orders");
            return state?.backfillDone === true;
        })).toBe(true);
    });

    it("counts stream updates in `stats.updated` and records `lastEventAt`", async () => {
        const marker = `obs-update-${crypto.randomUUID()}`;
        const doc: any = await rest.insertOne("orders", { title: marker });
        expect(await waitFor(async () => Boolean(await dest.db().collection("orders").findOne({ title: marker })))).toBe(true);

        await rest.updateOne("orders", doc._id, { $set: { title: `${marker}-paid` } });
        expect(await waitFor(async () => (await dest.db().collection("orders").countDocuments({ title: `${marker}-paid` })) === 1)).toBe(true);

        expect(await waitFor(async () => {
            const [state] = await getReplicationState(TENANT, DEST_ID, "orders");
            return (state?.stats?.updated ?? 0) >= 1;
        }, 12_000)).toBe(true);

        const [state] = await getReplicationState(TENANT, DEST_ID, "orders");
        expect(state?.lastEventAt).toBeInstanceOf(Date);
        expect(typeof state?.lagMs).toBe("number");
        expect(state!.lagMs!).toBeGreaterThanOrEqual(0);
    }, 30_000);

    it("exposes the lag through `replicationMetrics()`", async () => {
        const entry = replicationMetrics().find((m) => m.tenant === TENANT && m.destination === DEST_ID && m.collection === "orders");
        expect(entry).toBeDefined();
        expect(entry?.backfillDone).toBe(true);
        expect(entry?.lastEventAt).toBeString();
        expect(typeof entry?.lagMs).toBe("number");
    });
});
