import { describe, it, expect, beforeAll, afterAll, spyOn } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DuckdbQuackInstance, DuckdbQuackPool, DuckdbQuackServer, DuckdbQuackError, DEFAULT_PORT, formatTimestamp } from "../index";
import { freePort } from "./helpers";

/**
 * `@anteros/duckdb`, tested against the real thing.
 *
 * The Quack half is exercised **end to end**: a `DuckdbQuackServer` on one side
 * runs `CALL quack_serve(...)`, a `DuckdbQuackInstance` on the other attaches it —
 * no mock, because the protocol is the feature.
 *
 * The first run downloads the `quack` extension (needs network, ~3 s); DuckDB
 * caches it, so the suite is offline from the second run on.
 */

// ─── A quack server to talk to ────────────────────────────────────────────
//
// The server runs in its **own process** (see `fixtures/quack-server.ts`): the
// remote tests reach it over the protocol, so the engine's native thread never
// runs inside the test runner. `serverDb` is a client that only runs
// server-side statements — the "owner's view" the tests assert against.
//
// The clients are created **once** for the file, not one per test: creating and
// closing many native DuckDB instances inside `bun test` made the runner segfault
// intermittently (a Bun + native finalizer bug, not an assertion failure).

const SERVER_SCRIPT = join(import.meta.dir, "fixtures", "quack-server.ts");
const TOKEN = "test-secret";

let serverProcess: Bun.Subprocess | null = null;
let serverUrl = "";
let serverDb: DuckdbQuackInstance;
/** One client shared by every remote test that needs no special option. */
let defaultDb: DuckdbQuackInstance;

/** Spawn the server process, and wait for its `READY` line. */
async function startServer(): Promise<string> {
    const port = freePort();
    const proc = Bun.spawn(["bun", SERVER_SCRIPT], {
        cwd: import.meta.dir,
        env: { ...process.env, QUACK_TEST_PORT: String(port), QUACK_TEST_TOKEN: TOKEN },
        stdout: "pipe",
        stderr: "pipe",
    });

    const reader = (proc.stdout as ReadableStream).getReader();
    const decoder = new TextDecoder();
    let output = "";

    while (!output.includes("READY")) {
        const chunk = await Promise.race([
            reader.read(),
            new Promise<never>((_, reject) =>
                setTimeout(() => reject(new Error("the quack server never printed READY")), 60_000),
            ),
        ]);
        if (chunk.done) break;
        output += decoder.decode(chunk.value);
    }

    const match = /READY (quack:\S+)/.exec(output);
    if (!match) throw new Error(`the quack server did not start: ${output}`);
    serverProcess = proc;
    return match[1]!;
}

beforeAll(async () => {
    serverUrl = await startServer();
    serverDb = new DuckdbQuackInstance({ url: serverUrl, token: TOKEN });
    defaultDb = new DuckdbQuackInstance({ url: serverUrl, token: TOKEN });
}, 120_000);

afterAll(async () => {
    await defaultDb?.close().catch(() => {});
    await serverDb?.close().catch(() => {});
    serverProcess?.kill("SIGTERM");
    await serverProcess?.exited.catch(() => {});
});

// ─── Without a remote: the local instance ─────────────────────────────────

describe("@anteros/duckdb — local instance", () => {
    it("opens lazily, runs SQL, and closes", async () => {
        const db = new DuckdbQuackInstance();
        expect(db.isConnected).toBe(false);
        expect(db.isAttached).toBe(false);

        const { rows } = await db.exec("SELECT 42 AS n, 'a' AS s");
        expect(rows).toEqual([{ n: 42, s: "a" }]);
        expect(db.isConnected).toBe(true);

        await db.raw();          // the escape hatch opens it too, and is idempotent
        await db.close();
        await expect(db.exec("SELECT 1")).rejects.toThrow(/closed/i);
    });

    it("reports how long the statement took", async () => {
        const db = new DuckdbQuackInstance();
        const result = await db.exec("SELECT 1 AS n");

        expect(result.rows).toEqual([{ n: 1 }]);
        expect(typeof result.duration_ms).toBe("number");
        expect(result.duration_ms).toBeGreaterThanOrEqual(0);

        await db.close();
    });

    it("binds values instead of interpolating them", async () => {
        const db = new DuckdbQuackInstance();
        const { rows } = await db.exec("SELECT $1 AS v", ["a'b"]);
        expect(rows).toEqual([{ v: "a'b" }]);
        await db.close();
    });

    it("creates the default event-log table, and says so only once", async () => {
        const db = new DuckdbQuackInstance();

        const created = await db.createTable("events");
        expect(created).toEqual({ table: "events", columns: ["id", "ts", "data"], created: true });
        expect((await db.createTable("events")).created).toBe(false);

        await db.close();
    });

    it("creates a table with an explicit schema, and lists it", async () => {
        const db = new DuckdbQuackInstance();
        const info = await db.createTable("metrics", [
            { name: "key", type: "string" },
            { name: "value", type: "double" },
        ]);

        expect(info.columns).toEqual(["key", "value"]);
        expect(await db.listTables()).toContain("metrics");

        await db.close();
    });

    it("drops a table, reporting whether it was there", async () => {
        const db = new DuckdbQuackInstance();
        await db.createTable("gone");

        expect((await db.deleteTable("gone")).dropped).toBe(true);
        expect((await db.deleteTable("gone")).dropped).toBe(false);
        await expect(db.exec(`SELECT * FROM "gone"`)).rejects.toThrow();

        await db.close();
    });

    it("queues rows in the background, into a table it creates on the spot", async () => {
        const db = new DuckdbQuackInstance();

        const result = await db.ingest({ table: "logs", rows: [{ data: { hello: "world" } }] });
        expect(result).toEqual({ table: "logs", queued: 1 });

        await db.flush();
        const { rows } = await db.exec(`SELECT * FROM "logs"`);
        expect(rows).toHaveLength(1);
        expect(String(rows[0]!.id)).toMatch(/^[0-9a-f-]{36}$/);          // default id
        expect(String(rows[0]!.ts).length).toBeGreaterThan(10);           // default timestamp
        expect(JSON.parse(String(rows[0]!.data))).toEqual({ hello: "world" });

        await db.close();
    });

    it("keeps the values a row provides, Date included", async () => {
        const db = new DuckdbQuackInstance();
        await db.ingest({
            table: "explicit",
            rows: [{ id: "e1", ts: new Date(2026, 0, 2, 3, 4, 5), data: { n: 1 } }],
        });
        await db.flush();

        const { rows } = await db.exec(`SELECT * FROM "explicit"`);
        expect(rows[0]!.id).toBe("e1");
        expect(String(rows[0]!.ts)).toContain("2026-01-02 03:04:05");

        await db.close();
    });

    it("batches a large ingest and keeps every row, in order", async () => {
        const db = new DuckdbQuackInstance();

        const rows = Array.from({ length: 1200 }, (_, i) => ({ id: `r${String(i).padStart(4, "0")}`, data: { i } }));
        await db.ingest({ table: "bulk", rows });
        await db.ingest({ table: "bulk", rows: [{ id: "zzz", data: { i: -1 } }] });
        await db.flush();

        const counted = await db.exec(`SELECT count(*) AS n FROM "bulk"`);
        expect(Number(counted.rows[0]!.n)).toBe(1201);

        const { rows: all } = await db.exec(`SELECT id FROM "bulk"`);
        expect(all[all.length - 1]!.id).toBe("zzz"); // the second call landed after the first

        await db.close();
    });

    it("surfaces a failed background write through `flush()`, and still calls `onError`", async () => {
        const failures: Error[] = [];
        const db = new DuckdbQuackInstance({ onError: (error) => failures.push(error) });

        // `must` is NOT NULL and has no default — the row leaves it out, so the
        // INSERT is refused. (`id` and `ts` would have been filled for us.)
        await db.createTable("strict", [{ name: "must", type: "string", required: true }]);
        await expect(db.ingest({ table: "strict", rows: [{ other: 1 }] })).resolves.toEqual({ table: "strict", queued: 1 });

        // The hook sees it immediately…
        await expect(db.flush()).rejects.toThrow(/strict/);
        expect(failures).toHaveLength(1);
        expect(failures[0]!.message).toContain("strict");

        // …and the error is reported once: a second flush is clean.
        await expect(db.flush()).resolves.toBeUndefined();
        const { rows } = await db.exec(`SELECT count(*) AS n FROM "strict"`);
        expect(Number(rows[0]!.n)).toBe(0);

        await db.close();
    });

    it("names the failing row when a batch is refused", async () => {
        const db = new DuckdbQuackInstance();
        await db.exec("CREATE TABLE items (id VARCHAR, v INTEGER)");
        await db.ingest({
            table: "items",
            rows: [
                { id: "ok", v: 1 },
                { id: "bad", v: "not-an-integer" },
            ],
        });

        await expect(db.flush()).rejects.toMatchObject({ code: "DUCKDB_ROW_FAILED" });
        await expect(db.flush()).resolves.toBeUndefined();
        // The good row landed; the bad one did not.
        expect((await db.exec("SELECT id FROM items")).rows).toEqual([{ id: "ok" }]);

        await db.close();
    });

    it("takes insertBatchSize per call", async () => {
        const db = new DuckdbQuackInstance();
        await db.exec("CREATE TABLE items (id VARCHAR, v INTEGER)");
        await db.ingest({
            table: "items",
            rows: [
                { id: "ok", v: 1 },
                { id: "bad", v: "nope" },
            ],
            insertBatchSize: 1,
        });

        // One row per statement: the good row lands, the bad one fails on its own —
        // no batch replay, so no `DUCKDB_ROW_FAILED` wrapper.
        await expect(db.flush()).rejects.toThrow(/items/);
        await expect(db.flush()).resolves.toBeUndefined();
        expect((await db.exec("SELECT id FROM items")).rows).toEqual([{ id: "ok" }]);

        await db.close();
    });

    it("keeps a persisted HNSW index writable by default", async () => {
        const dir = await mkdtemp(join(tmpdir(), "quack-hnsw-"));
        const file = join(dir, "hnsw.duckdb");

        const first = new DuckdbQuackInstance({ dbPath: file });
        await first.exec("CREATE TABLE incidents (id VARCHAR, vec FLOAT[3])");
        await first.exec(`INSERT INTO incidents VALUES ('a', [1, 0, 0])`);
        await first.createVssIndex("incidents", { column: "vec", persist: true });
        await first.close();

        // Persistence is enabled by default, so a fresh process can write to the
        // table without any option: the extension binds the stored index.
        const second = new DuckdbQuackInstance({ dbPath: file });
        try {
            await second.ingest({ table: "incidents", rows: [{ id: "b", vec: [0, 1, 0] }] });
            await second.flush();
            expect((await second.exec("SELECT count(*) AS n FROM incidents")).rows).toEqual([{ n: "2" }]);
        } finally {
            await second.close();
            await rm(dir, { recursive: true, force: true });
        }
    }, 60_000);

    it("accepts a typed array as a FLOAT[N] value", async () => {
        const db = new DuckdbQuackInstance();
        await db.exec("CREATE TABLE vecs (id VARCHAR, vec FLOAT[3])");
        await db.ingest({ table: "vecs", rows: [{ id: "v1", vec: new Float32Array([1, 0.5, 0]) }] });
        await db.flush();

        expect((await db.exec("SELECT vec[1] AS x, vec[2] AS y FROM vecs")).rows)
            .toEqual([{ x: 1, y: 0.5 }]);
        await db.close();
    });

    it("refuses what cannot be interpreted", async () => {
        const db = new DuckdbQuackInstance();
        await expect(db.exec("   ")).rejects.toThrow(/needs a SQL statement/i);
        await expect(db.ingest({ table: "  ", rows: [] })).rejects.toThrow(/name is required/i);
        await expect(db.ingest({ table: "t", rows: null as any })).rejects.toThrow(/array/i);
        await expect(db.createTable("")).rejects.toThrow(/name is required/i);
        expect(() => new DuckdbQuackInstance({ db: "POROAWA" })).toThrow(/pass `url`/);
        await db.close();
    });

    it("queues nothing for an empty array", async () => {
        const db = new DuckdbQuackInstance();
        expect(await db.ingest({ table: "logs", rows: [] })).toEqual({ table: "logs", queued: 0 });
        await db.close();
    });

    it("builds a full-text index and searches it", async () => {
        const db = new DuckdbQuackInstance();
        await db.createTable("fts_docs", [
            { name: "document_identifier", type: "string", primaryKey: true },
            { name: "text_content", type: "string" },
            { name: "author", type: "string" },
            { name: "doc_version", type: "INTEGER" },
        ]);
        await db.ingest({
            table: "fts_docs",
            rows: [
                { document_identifier: "doc1", text_content: "The mallard is a dabbling duck.", author: "Hannes Mühleisen", doc_version: 3 },
                { document_identifier: "doc2", text_content: "The cat is a small carnivorous mammal.", author: "Laurens Kuiper", doc_version: 2 },
            ],
        });
        await db.flush();

        const index = await db.createFtsIndex("fts_docs", {
            id: "document_identifier",
            fields: ["text_content", "author"],
            stemmer: "english",
        });
        expect(index).toEqual({ table: "fts_docs", index: "fts_main_fts_docs" });

        const byText = await db.searchFts("fts_docs", "small cats", { id: "document_identifier" });
        expect(byText.rows.map((row) => row.document_identifier)).toEqual(["doc2"]);
        expect(Number(byText.rows[0]!.score)).toBeGreaterThan(0);

        const byAuthor = await db.searchFts("fts_docs", "Muhleisen", {
            id: "document_identifier",
            fields: "author",
            select: ["document_identifier", "author"],
            where: "doc_version > 2",
            limit: 5,
        });
        expect(byAuthor.rows).toEqual([
            { document_identifier: "doc1", author: "Hannes Mühleisen", score: expect.any(Number) },
        ]);

        // A typo in `fields` is an error, not an empty result.
        await expect(db.searchFts("fts_docs", "cats", { id: "document_identifier", fields: "unknown" }))
            .rejects.toThrow(/Unknown full-text field/i);

        // `select` is an array of column names — never raw SQL.
        await expect(db.searchFts("fts_docs", "cats", { id: "document_identifier", select: "text_content" as any }))
            .rejects.toThrow(/array of column names/i);

        // `score` is appended once, even when selected.
        const scored = await db.searchFts("fts_docs", "cats", {
            id: "document_identifier",
            select: ["document_identifier", "score"],
        });
        expect(Object.keys(scored.rows[0]!)).toEqual(["document_identifier", "score"]);

        // `overwrite: false` keeps the existing index: `author` is still searchable
        // even though the second declaration only names `text_content`.
        await db.createFtsIndex("fts_docs", {
            id: "document_identifier",
            fields: ["text_content"],
            overwrite: false,
        });
        expect((await db.searchFts("fts_docs", "Muhleisen", {
            id: "document_identifier",
            fields: "author",
        })).rows.map((row) => row.document_identifier)).toEqual(["doc1"]);

        expect(await db.dropFtsIndex("fts_docs")).toEqual({ table: "fts_docs", dropped: true });
        expect(await db.dropFtsIndex("fts_docs")).toEqual({ table: "fts_docs", dropped: false });

        await db.close();
    }, 120_000);

    it("keeps an incremental index current across ingest", async () => {
        const db = new DuckdbQuackInstance();
        await db.createTable("fts_live", [
            { name: "id", type: "string", primaryKey: true },
            { name: "body", type: "string" },
            { name: "author", type: "string" },
        ]);
        await db.ingest({ table: "fts_live", rows: [{ id: "d1", body: "The cat is a small mammal.", author: "Alice" }] });
        await db.flush();

        // `*` indexes every VARCHAR column; `incremental` installs the triggers.
        await db.createFtsIndex("fts_live", { id: "id", fields: "*", incremental: true });
        expect((await db.searchFts("fts_live", "mallard", { id: "id" })).rows).toEqual([]);

        await db.ingest({ table: "fts_live", rows: [{ id: "d2", body: "The mallard is a dabbling duck.", author: "Bob" }] });
        await db.flush();

        const found = await db.searchFts("fts_live", "mallard", { id: "id" });
        expect(found.rows.map((row) => row.id)).toEqual(["d2"]);

        await db.close();
    }, 120_000);

    it("accepts a single field name, and caps results at 100 by default", async () => {
        const db = new DuckdbQuackInstance();
        await db.createTable("fts_many", [
            { name: "id", type: "string", primaryKey: true },
            { name: "body", type: "string" },
        ]);
        await db.ingest({
            table: "fts_many",
            rows: Array.from({ length: 105 }, (_, index) => ({
                id: `d${String(index).padStart(3, "0")}`,
                body: `Document number ${index} about ducks.`,
            })),
        });
        await db.flush();

        // A single string is a valid `fields` value.
        const index = await db.createFtsIndex("fts_many", { id: "id", fields: "body" });
        expect(index).toEqual({ table: "fts_many", index: "fts_main_fts_many" });

        expect((await db.searchFts("fts_many", "ducks", { id: "id" })).rows).toHaveLength(100);
        expect((await db.searchFts("fts_many", "ducks", { id: "id", limit: 0 })).rows).toHaveLength(105);

        await db.close();
    }, 120_000);

    it("builds an HNSW index and searches the nearest vectors", async () => {
        const db = new DuckdbQuackInstance();
        await db.createTable("vss_vecs", [
            { name: "id", type: "string", primaryKey: true },
            { name: "vec", type: "FLOAT[3]" },
        ]);
        await db.ingest({
            table: "vss_vecs",
            rows: [
                { id: "v1", vec: [1, 0, 0] },
                { id: "v2", vec: [0, 1, 0] },
                { id: "v3", vec: [0, 0, 1] },
                { id: "v4", vec: [1, 1, 0] },
            ],
        });
        await db.flush();

        const info = await db.createVssIndex("vss_vecs", { column: "vec", metric: "cosine" });
        expect(info).toEqual({ table: "vss_vecs", index: "vss_vss_vecs_vec", metric: "cosine" });

        const { rows } = await db.searchVss("vss_vecs", [1, 0, 0], {
            column: "vec",
            metric: "cosine",
            limit: 2,
        });
        expect(rows.map((row) => row.id)).toEqual(["v1", "v4"]);
        expect(Number(rows[0]!.distance)).toBeCloseTo(0, 5);

        const selected = await db.searchVss("vss_vecs", [1, 0, 0], {
            column: "vec",
            metric: "cosine",
            select: ["id"],
            limit: 1,
        });
        expect(selected.rows).toEqual([{ id: "v1", distance: expect.any(Number) }]);

        const plan = (await db.exec(
            `EXPLAIN SELECT id FROM vss_vecs ORDER BY array_cosine_distance(vec, CAST([1, 0, 0] AS FLOAT[3])) LIMIT 2`,
        )).rows[0]!;
        expect(String(plan.explain_value)).toContain("Hnsw Index Scan");

        await expect(db.createVssIndex("vss_vecs", { column: "vec", metric: "nope" as any }))
            .rejects.toThrow(/Unknown VSS metric/i);
        await expect(db.searchVss("vss_vecs", [], { column: "vec" }))
            .rejects.toThrow(/non-empty array/i);
        await expect(db.searchVss("vss_vecs", [1, 0, 0], { column: "vec", limit: 0 }))
            .rejects.toThrow(/greater than 0/i);

        expect(await db.dropVssIndex("vss_vecs", { column: "vec" })).toEqual({
            table: "vss_vecs",
            index: "vss_vss_vecs_vec",
            dropped: true,
        });
        expect(await db.dropVssIndex("vss_vecs", { column: "vec" })).toMatchObject({ dropped: false });

        await db.close();
    }, 120_000);

    it("creates the folder of a new database file", async () => {
        const directory = await mkdtemp(join(tmpdir(), "quack-dir-"));
        const file = join(directory, "nested", "deeper", "analytics.duckdb");

        const db = new DuckdbQuackInstance({ dbPath: file });
        try {
            await db.connect();
            await db.exec("CREATE TABLE t AS SELECT 1 AS n");
            expect(await Bun.file(file).exists()).toBe(true);
        } finally {
            await db.close();
            await rm(directory, { recursive: true, force: true });
        }
    }, 60_000);

    it("takes httpfs settings from options", async () => {
        const db = new DuckdbQuackInstance({ settings: { httpfs_connection_caching: false } });
        try {
            await db.connect();
            const { rows } = await db.exec(
                "SELECT current_setting('httpfs_connection_caching') AS caching",
            );
            expect(rows).toEqual([{ caching: false }]);
        } finally {
            await db.close();
        }
    }, 60_000);

    it("purges rows older than a retention window", async () => {
        const db = new DuckdbQuackInstance();
        await db.exec("CREATE TABLE ttl (id VARCHAR, ts TIMESTAMP)");
        await db.exec(`INSERT INTO ttl VALUES ('old', now() - INTERVAL 40 DAY), ('new', now())`);

        expect(await db.purge({ table: "ttl", column: "ts", ttl: "30d" }))
            .toEqual({ table: "ttl", deleted: 1 });
        expect((await db.exec("SELECT id FROM ttl")).rows).toEqual([{ id: "new" }]);

        await db.close();
    }, 60_000);

    it("batches a purge instead of one giant delete", async () => {
        const db = new DuckdbQuackInstance();
        await db.exec("CREATE TABLE ttl (id VARCHAR, ts TIMESTAMP)");
        await db.exec(`INSERT INTO ttl VALUES
            ('a', now() - INTERVAL 40 DAY),
            ('b', now() - INTERVAL 41 DAY),
            ('c', now() - INTERVAL 42 DAY),
            ('d', now())`);

        expect(await db.purge({ table: "ttl", column: "ts", ttl: "30d", batch: 1 }))
            .toEqual({ table: "ttl", deleted: 3 });
        expect((await db.exec("SELECT id FROM ttl")).rows).toEqual([{ id: "d" }]);

        await db.close();
    }, 60_000);

    it("narrows the window with a predicate, or uses an explicit Date", async () => {
        const db = new DuckdbQuackInstance();
        await db.exec("CREATE TABLE logs (id VARCHAR, kind VARCHAR, ts TIMESTAMP)");
        await db.exec(`INSERT INTO logs VALUES
            ('l1', 'log', now() - INTERVAL 40 DAY),
            ('l2', 'log', now() - INTERVAL 50 DAY),
            ('a1', 'audit', now() - INTERVAL 40 DAY)`);

        expect(await db.purge({ table: "logs", column: "ts", ttl: "30d", where: "kind = 'log'" }))
            .toEqual({ table: "logs", deleted: 2 });
        expect((await db.exec("SELECT id FROM logs")).rows).toEqual([{ id: "a1" }]);

        // A Date is an explicit cutoff — anything older than tomorrow goes.
        expect(await db.purge({ table: "logs", column: "ts", ttl: new Date(Date.now() + 86_400_000) }))
            .toEqual({ table: "logs", deleted: 1 });
        expect((await db.exec("SELECT count(*) AS n FROM logs")).rows).toEqual([{ n: "0" }]);

        await db.close();
    }, 60_000);

    it("schedules a retention job on a timer", async () => {
        const db = new DuckdbQuackInstance();
        await db.exec("CREATE TABLE ttl (id VARCHAR, ts TIMESTAMP)");
        await db.exec(`INSERT INTO ttl VALUES ('old', now() - INTERVAL 40 DAY)`);

        const job = db.retention({ table: "ttl", column: "ts", ttl: "30d", every: "1s" });
        try {
            expect(job.running).toBe(true);
            await Bun.sleep(1300); // runOnStart is immediate; the timer would catch a miss
            expect((await db.exec("SELECT count(*) AS n FROM ttl")).rows).toEqual([{ n: "0" }]);
        } finally {
            job.stop();
            expect(job.running).toBe(false);
            await db.close();
        }
    }, 60_000);

    it("rolls a purge back inside a transaction", async () => {
        const db = new DuckdbQuackInstance();
        await db.exec("CREATE TABLE ttl (id VARCHAR, ts TIMESTAMP)");
        await db.exec(`INSERT INTO ttl VALUES ('old', now() - INTERVAL 40 DAY)`);

        await expect(db.transaction(async () => {
            expect(await db.purge({ table: "ttl", column: "ts", ttl: "30d" }))
                .toEqual({ table: "ttl", deleted: 1 });
            throw new Error("abort-purge");
        })).rejects.toThrow("abort-purge");
        expect((await db.exec("SELECT count(*) AS n FROM ttl")).rows).toEqual([{ n: "1" }]);

        await db.close();
    }, 60_000);

    it("persists an HNSW index in a file when asked", async () => {
        const directory = await mkdtemp(join(tmpdir(), "quack-vss-"));
        const file = join(directory, "vecs.duckdb");

        const first = new DuckdbQuackInstance({ dbPath: file });
        await first.createTable("vecs", [
            { name: "id", type: "string", primaryKey: true },
            { name: "vec", type: "FLOAT[3]" },
        ]);
        await first.ingest({
            table: "vecs",
            rows: [{ id: "v1", vec: [1, 0, 0] }, { id: "v2", vec: [0, 1, 0] }],
        });
        await first.flush();

        // Experimental persistence is on by default: a file accepts the index
        // without asking for it.
        expect((await first.createVssIndex("vecs", { column: "vec" })).index).toBe("vss_vecs_vec");
        await first.close();

        const again = new DuckdbQuackInstance({ dbPath: file });
        const { rows } = await again.searchVss("vecs", [1, 0, 0], { column: "vec", metric: "cosine", limit: 1 });
        expect(rows.map((row) => row.id)).toEqual(["v1"]);
        await again.close();

        await rm(directory, { recursive: true, force: true });
    }, 120_000);

    it("sets, reads, lists and resets session variables", async () => {
        const db = new DuckdbQuackInstance();

        expect(await db.setVar("my_var", 30)).toEqual({ name: "my_var" });
        expect(await db.getVar("my_var")).toBe(30);
        expect((await db.exec("SELECT 20 + $my_var AS total")).rows).toEqual([{ total: 50 }]);

        // Quoted names work too.
        await db.setVar("my string", "hello");
        expect(await db.getVar("my string")).toBe("hello");

        await db.setVar("my_date", new Date(2026, 0, 2, 3, 4, 5));
        expect(String(await db.getVar("my_date"))).toContain("2026-01-02 03:04:05");

        const variables = await db.listVars();
        expect(variables.find((variable) => variable.name === "my_var"))
            .toEqual({ name: "my_var", value: "30", type: "INTEGER" });
        expect(variables.find((variable) => variable.name === "my string")?.type).toBe("VARCHAR");

        await db.resetVar("my_var");
        expect(await db.getVar("my_var")).toBeNull();
        expect(await db.getVar("never_set")).toBeNull();

        // A variable can hold a query result — raw SQL for the DuckDB types.
        await db.exec("SET VARIABLE my_list = (SELECT list(x) FROM range(3) t(x))");
        expect(await db.getVar("my_list")).toEqual(["0", "1", "2"]);

        await db.close();
    }, 60_000);

    it("commits and rolls back a transaction", async () => {
        const db = new DuckdbQuackInstance();
        await db.createTable("tx", [
            { name: "id", type: "string" },
            { name: "v", type: "INTEGER" },
        ]);

        await db.transaction(async (tx) => {
            await tx.exec("INSERT INTO tx VALUES ($1, $2)", ["a", 1]);
            await tx.exec("INSERT INTO tx VALUES ($1, $2)", ["b", 2]);
        });
        expect((await db.exec("SELECT id FROM tx ORDER BY id")).rows).toEqual([{ id: "a" }, { id: "b" }]);

        await expect(db.transaction(async (tx) => {
            await tx.exec("INSERT INTO tx VALUES ($1, $2)", ["c", 3]);
            throw new Error("abort");
        })).rejects.toThrow("abort");
        expect((await db.exec("SELECT count(*) AS n FROM tx")).rows).toEqual([{ n: "2" }]);

        // `ingest` joins a local transaction too.
        await expect(db.transaction(async () => {
            await db.ingest({ table: "tx", rows: [{ id: "c", v: 3 }] });
            await db.flush();
            throw new Error("abort-ingest");
        })).rejects.toThrow("abort-ingest");
        expect((await db.exec("SELECT count(*) AS n FROM tx")).rows).toEqual([{ n: "2" }]);

        // An `upsert` insert joins the local transaction too.
        const docs = await db.table("tx_docs_local");
        await docs.ingest([{ ref: "A-1" }]);
        await docs.flush();
        await expect(db.transaction(async () => {
            expect(await db.update({
                table: "tx_docs_local",
                where: "data->>'ref' = 'A-2'",
                set: { ref: "A-2" },
                upsert: true,
            })).toEqual({ table: "tx_docs_local", updated: 0, inserted: 1 });
            throw new Error("abort-upsert");
        })).rejects.toThrow("abort-upsert");
        expect((await db.exec("SELECT count(*) AS n FROM tx_docs_local")).rows).toEqual([{ n: "1" }]);

        await expect(db.transaction(async () => {
            await db.transaction(async () => {});
        })).rejects.toThrow(/Nested transactions/);

        await db.close();
    }, 60_000);

    it("runs a batch of updates as one unit", async () => {
        const db = new DuckdbQuackInstance();
        const docs = await db.table("batch");
        await docs.ingest([{ ref: "A-1", total: 1 }]);
        await docs.flush();

        expect(await db.update([])).toEqual([]);

        const results = await db.update([
            { table: "batch", where: "data->>'ref' = 'A-1'", set: { total: 2 } },
            { table: "batch", where: "data->>'ref' = 'A-2'", set: { ref: "A-2", total: 7 }, upsert: true },
        ]);
        expect(results).toEqual([
            { table: "batch", updated: 1 },
            { table: "batch", updated: 0, inserted: 1 },
        ]);
        expect((await db.exec(
            "SELECT data->>'ref' AS ref, CAST(data->>'total' AS INTEGER) AS total FROM batch ORDER BY ref",
        )).rows).toEqual([{ ref: "A-1", total: 2 }, { ref: "A-2", total: 7 }]);

        // A failure anywhere rolls the whole batch back.
        await expect(db.update([
            { table: "batch", where: "data->>'ref' = 'A-1'", set: { total: 99 } },
            { table: "batch", where: "data->>'ref' = 'A-3'", set: null as any },
        ])).rejects.toThrow(/set/i);
        expect((await db.exec("SELECT CAST(data->>'total' AS INTEGER) AS total FROM batch WHERE data->>'ref' = 'A-1'")).rows)
            .toEqual([{ total: 2 }]);

        // Inside an open transaction, the batch joins it instead of nesting one.
        await expect(db.transaction(async () => {
            await db.update([
                { table: "batch", where: "data->>'ref' = 'A-1'", set: { total: 50 } },
                { table: "batch", where: "data->>'ref' = 'A-4'", set: { ref: "A-4" }, upsert: true },
            ]);
            throw new Error("abort-batch");
        })).rejects.toThrow("abort-batch");
        expect((await db.exec("SELECT count(*) AS n FROM batch")).rows).toEqual([{ n: "2" }]);
        expect((await db.exec("SELECT CAST(data->>'total' AS INTEGER) AS total FROM batch WHERE data->>'ref' = 'A-1'")).rows)
            .toEqual([{ total: 2 }]);

        await db.close();
    }, 60_000);

    it("runs replace and delete batches as one unit", async () => {
        const db = new DuckdbQuackInstance();
        const docs = await db.table("batch_crud");
        await docs.ingest([
            { ref: "A-1", zone: "A" },
            { ref: "A-2", zone: "B" },
            { ref: "A-3", zone: "C" },
        ]);
        await docs.flush();

        expect(await db.replace([
            { table: "batch_crud", where: "data->>'ref' = 'A-1'", set: { ref: "A-1", zone: "R" } },
            { table: "batch_crud", where: "data->>'ref' = 'A-2'", set: { ref: "A-2", zone: "S" } },
        ])).toEqual([
            { table: "batch_crud", replaced: 1 },
            { table: "batch_crud", replaced: 1 },
        ]);

        expect(await db.delete([
            { table: "batch_crud", where: "data->>'ref' = 'A-3'" },
            { table: "batch_crud", where: "data->>'ref' = 'ZZ'" },
        ])).toEqual([
            { table: "batch_crud", deleted: 1 },
            { table: "batch_crud", deleted: 0 },
        ]);
        expect(await db.delete([])).toEqual([]);

        // A failing entry rolls the whole batch back.
        await expect(db.delete([
            { table: "batch_crud", where: "data->>'ref' = 'A-1'" },
            { table: "batch_crud", where: " " },
        ])).rejects.toThrow(/needs `where`/i);
        expect((await db.exec("SELECT data->>'ref' AS ref FROM batch_crud ORDER BY ref")).rows)
            .toEqual([{ ref: "A-1" }, { ref: "A-2" }]);

        await db.close();
    }, 60_000);
});

describe("@anteros/duckdb — timestamp helper", () => {
    it("formats a Date as the wall clock DuckDB reads back", () => {
        expect(formatTimestamp(new Date(2026, 0, 5, 3, 7, 9))).toBe("2026-01-05 03:07:09");
    });
});

// ─── With a remote: the Quack protocol ────────────────────────────────────

describe("@anteros/duckdb — Quack remote", () => {
    it("attaches the remote and reads one of its tables", async () => {
        const db = defaultDb;
        expect(db.isAttached).toBe(false);

        const { rows } = await db.exec("SELECT * FROM hello");
        expect(rows).toEqual([{ s: "world" }]);
        expect(db.isAttached).toBe(true);

    }, 60_000);

    it("honours the catalog alias", async () => {
        const db = new DuckdbQuackInstance({ url: serverUrl, token: TOKEN, as: "remote" });
        expect(db.alias).toBe("remote");

        const { connection } = await db.raw();
        const reader = await connection.runAndReadAll("SELECT * FROM remote.hello");
        expect(reader.getRowObjectsJson()).toEqual([{ s: "world" }]);

        await db.close();
    }, 60_000);

    it("sends the ATTACH options it was given", async () => {
        const db = new DuckdbQuackInstance({
            url: serverUrl,
            token: TOKEN,
            clientId: "test-client",
            heartbeatTimeout: 30,
        });
        try {
            expect((await db.exec("SELECT 42 AS n")).rows).toEqual([{ n: 42 }]);
        } finally {
            await db.close();
        }
    }, 60_000);

    it("refuses a client id shorter than Quack's minimum", async () => {
        const db = new DuckdbQuackInstance({ url: serverUrl, token: TOKEN, clientId: "abc" });
        try {
            await expect(db.connect()).rejects.toThrow(/client id/i);
        } finally {
            await db.close().catch(() => {});
        }
    }, 60_000);

    it("re-attaches explicitly when automatic retry is off", async () => {
        const directory = await mkdtemp(join(tmpdir(), "quack-reattach-"));
        const file = join(directory, "reattach.duckdb");
        const port = freePort();
        const token = "reattach-token";

        const first = new DuckdbQuackServer({ port, token, dbPath: file });
        await first.start();
        const db = new DuckdbQuackInstance({ url: first.url, token, autoReattach: false });

        try {
            await db.exec("CREATE TABLE t AS SELECT 7 AS n");
            await first.stop();

            // The attachment died with the first server's database instance.
            const second = new DuckdbQuackServer({ port, token, dbPath: file });
            await second.start();
            try {
                await expect(db.exec("SELECT n FROM t")).rejects.toMatchObject({
                    code: "DUCKDB_QUACK_DATABASE_INVALIDATED",
                });

                await db.reattach();
                expect((await db.exec("SELECT n FROM t")).rows).toEqual([{ n: 7 }]);
            } finally {
                await second.stop();
            }
        } finally {
            await db.close().catch(() => {});
            await rm(directory, { recursive: true, force: true });
        }
    }, 120_000);

    it("re-attaches transparently for a read after the server restarts", async () => {
        const directory = await mkdtemp(join(tmpdir(), "quack-auto-reattach-"));
        const file = join(directory, "auto.duckdb");
        const port = freePort();
        const token = "auto-token";

        const first = new DuckdbQuackServer({ port, token, dbPath: file });
        await first.start();
        const db = new DuckdbQuackInstance({ url: first.url, token });

        try {
            await db.exec("CREATE TABLE t AS SELECT 11 AS n");
            await first.stop();

            const second = new DuckdbQuackServer({ port, token, dbPath: file });
            await second.start();
            try {
                // No try/catch, no manual reattach: `autoReattach: 'reads'` is the default.
                expect((await db.exec("SELECT n FROM t")).rows).toEqual([{ n: 11 }]);
            } finally {
                await second.stop();
            }
        } finally {
            await db.close().catch(() => {});
            await rm(directory, { recursive: true, force: true });
        }
    }, 120_000);

    it("does not retry a write after invalidation", async () => {
        const directory = await mkdtemp(join(tmpdir(), "quack-write-invalid-"));
        const file = join(directory, "write.duckdb");
        const port = freePort();
        const token = "write-token";

        const first = new DuckdbQuackServer({ port, token, dbPath: file });
        await first.start();
        const db = new DuckdbQuackInstance({ url: first.url, token });

        try {
            await db.exec("SELECT 1"); // attach before the restart
            await first.stop();
            const second = new DuckdbQuackServer({ port, token, dbPath: file });
            await second.start();
            try {
                // A write is never retried by default: it may have committed first.
                await expect(db.exec("CREATE TABLE x AS SELECT 1 AS n")).rejects.toMatchObject({
                    code: "DUCKDB_QUACK_DATABASE_INVALIDATED",
                });

                await db.reattach();
                await db.exec("CREATE TABLE x AS SELECT 1 AS n");
                expect((await db.exec("SELECT n FROM x")).rows).toEqual([{ n: 1 }]);
            } finally {
                await second.stop();
            }
        } finally {
            await db.close().catch(() => {});
            await rm(directory, { recursive: true, force: true });
        }
    }, 120_000);

    it("retries a write when autoReattach is true", async () => {
        const directory = await mkdtemp(join(tmpdir(), "quack-write-retry-"));
        const file = join(directory, "retry.duckdb");
        const port = freePort();
        const token = "retry-token";

        const first = new DuckdbQuackServer({ port, token, dbPath: file });
        await first.start();
        const db = new DuckdbQuackInstance({ url: first.url, token, autoReattach: true });

        try {
            await db.exec("SELECT 1"); // attach before the restart
            await first.stop();

            const second = new DuckdbQuackServer({ port, token, dbPath: file });
            await second.start();
            try {
                // `true` retries any statement: the write is replayed once.
                await db.exec("CREATE TABLE x AS SELECT 2 AS n");
                expect((await db.exec("SELECT n FROM x")).rows).toEqual([{ n: 2 }]);
            } finally {
                await second.stop();
            }
        } finally {
            await db.close().catch(() => {});
            await rm(directory, { recursive: true, force: true });
        }
    }, 120_000);

    it("accepts a typed array on the remote", async () => {
        const db = defaultDb;
        await db.exec("CREATE TABLE vecs_typed (id VARCHAR, vec FLOAT[3])");
        try {
            await db.ingest({ table: "vecs_typed", rows: [{ id: "v1", vec: new Float32Array([0, 1, 0]) }] });
            await db.flush();
            expect((await serverDb.exec("SELECT vec[2] AS y FROM vecs_typed")).rows).toEqual([{ y: 1 }]);
        } finally {
            await db.deleteTable("vecs_typed").catch(() => {});
        }
    }, 60_000);

    it("writes on the remote, and the server sees it", async () => {
        const db = defaultDb;
        await db.exec("CREATE TABLE from_client AS SELECT 7 AS n");

        const seen = (await serverDb.exec("SELECT n FROM from_client")).rows;
        expect(seen).toEqual([{ n: 7 }]);
    }, 60_000);

    it("creates a table on the remote and ingests into it through SQL", async () => {
        const db = defaultDb;

        // The remote is a catalog like any other: qualify the table and everything
        // goes over the wire.
        await db.exec(`CREATE TABLE events ("id" VARCHAR, "ts" TIMESTAMP, "data" JSON)`);
        await db.exec(`INSERT INTO events VALUES ('evt-1', TIMESTAMP '2026-10-16 12:00:00', CAST('{"ok":true}' AS JSON))`);

        const seen = (await serverDb.exec("SELECT id, data FROM events")).rows;
        expect(seen).toEqual([{ id: "evt-1", data: '{"ok":true}' }]);

    }, 60_000);

    it("makes the remote the default catalog — the local one stays reachable", async () => {
        const db = defaultDb;

        // The client connection attaches the remote and runs `USE` on the alias.
        const { connection } = await db.raw();
        const remote = await connection.runAndReadAll("SELECT * FROM hello");
        expect(remote.getRowObjectsJson()).toEqual([{ s: "world" }]);

        // The client's own in-memory catalog is still reachable, qualified.
        await connection.run("CREATE TABLE memory.local_probe AS SELECT 1 AS n");
        const local = await connection.runAndReadAll("SELECT * FROM memory.local_probe");
        expect(local.getRowObjectsJson()).toEqual([{ n: 1 }]);

    }, 60_000);

    it("declares the fields of a table on the remote, and ingests into it", async () => {
        const db = defaultDb;
        const fields = [
            { name: "prix", type: "DOUBLE" },
            { name: "libelle", type: "string" },
            { name: "date", type: "DATE" },
            { name: "guichet", type: "string" },
            { name: "zone", type: "string" },
        ];

        const info = await db.createTable("tickets", fields);
        expect(info.created).toBe(true);
        expect(info.columns).toEqual(["prix", "libelle", "date", "guichet", "zone"]);
        expect(await db.createTable("tickets", fields)).toMatchObject({ created: false });

        const { queued } = await db.ingest({
            table: "tickets",
            rows: [
                { prix: 500, libelle: "Ticket unitaire", date: "2026-10-01", guichet: "G1", zone: "Zone A" },
                { prix: 1500, libelle: "Pass journée", date: "2026-10-02", guichet: "G2", zone: "Zone B" },
            ],
            columns: fields,
        });
        expect(queued).toBe(2);
        await db.flush();

        // The server — the owner of the data — sees exactly those rows.
        const seen = await serverDb.exec("SELECT libelle, prix FROM tickets ORDER BY prix");
        expect(seen.rows).toEqual([
            { libelle: "Ticket unitaire", prix: 500 },
            { libelle: "Pass journée", prix: 1500 },
        ]);

        expect(await db.listTables()).toContain("tickets");
    }, 60_000);

    it("declares tables at initialization, and creates them in the background", async () => {
        const db = new DuckdbQuackInstance({
            url: serverUrl,
            token: TOKEN,
            tables: [
                {
                    name: "schema_created",
                    fields: [
                        { name: "prix", type: "DOUBLE" },
                        { name: "libelle", type: "string" },
                    ],
                },
            ],
        });

        await db.connect();
        const report = await db.syncSchema();          // waits for the background sync
        expect(report.tables).toEqual([
            { table: "schema_created", created: true, added: [], retyped: [] },
        ]);

        // The owner of the data sees the table, with the declared fields.
        const { rows } = await serverDb.exec(
            `SELECT column_name, data_type FROM information_schema.columns
              WHERE table_name = 'schema_created' ORDER BY ordinal_position`,
        );
        expect(rows).toEqual([
            { column_name: "prix", data_type: "DOUBLE" },
            { column_name: "libelle", data_type: "VARCHAR" },
        ]);

        // Idempotent: a second sync has nothing left to do.
        expect((await db.syncSchema()).tables[0]).toMatchObject({ created: false, added: [], retyped: [] });

        await db.close();
    }, 60_000);

    it("adds missing fields and retypes changed ones — never drops a field", async () => {
        await serverDb.exec("CREATE TABLE schema_migrated (prix VARCHAR, legacy VARCHAR)");
        await serverDb.exec("INSERT INTO schema_migrated VALUES ('42', 'keep-me')");

        const db = new DuckdbQuackInstance({
            url: serverUrl,
            token: TOKEN,
            tables: [
                {
                    name: "schema_migrated",
                    fields: [
                        { name: "prix", type: "DOUBLE" },
                        { name: "libelle", type: "string" },
                    ],
                },
            ],
        });

        const report = await db.syncSchema();
        expect(report.tables[0]).toMatchObject({ created: false, added: ["libelle"], retyped: ["prix"] });

        // prix was cast, libelle added, and `legacy` — not declared — is untouched.
        const { rows } = await serverDb.exec("SELECT prix, libelle, legacy FROM schema_migrated");
        expect(rows).toEqual([{ prix: 42, libelle: null, legacy: "keep-me" }]);

        await db.close();
    }, 60_000);

    it("creates a data table in the background and ingests JSON documents", async () => {
        const db = defaultDb;
        const tickets = await db.table("json_tickets");

        const { queued } = await tickets.ingest([
            { libelle: "Ticket unitaire", prix: 500, guichet: "G1" },
            { libelle: "Pass journée", prix: 1500, guichet: "G2" },
        ]);
        expect(queued).toBe(2);
        await tickets.flush();

        const { rows } = await db.exec(
            `SELECT data->>'libelle' AS libelle, CAST(data->>'prix' AS DOUBLE) AS prix, ts IS NOT NULL AS has_ts
               FROM json_tickets ORDER BY prix`,
        );
        expect(rows).toEqual([
            { libelle: "Ticket unitaire", prix: 500, has_ts: true },
            { libelle: "Pass journée", prix: 1500, has_ts: true },
        ]);

        // The shape is exactly two columns: data (JSON) and ts (TIMESTAMP).
        const { rows: columns } = await serverDb.exec(
            `SELECT column_name, data_type FROM information_schema.columns
              WHERE table_name = 'json_tickets' ORDER BY column_name`,
        );
        expect(columns).toEqual([
            { column_name: "data", data_type: "JSON" },
            { column_name: "ts", data_type: "TIMESTAMP" },
        ]);

    }, 60_000);

    it("maps the ts column to a field of the document", async () => {
        const db = defaultDb;
        const events = await db.table("json_events", { ts: "createdAt" });

        await events.ingest([
            { ref: "A-1", createdAt: "2026-10-01T08:30:00Z" },
            { ref: "A-2", createdAt: "2026-10-02T09:00:00Z" },
        ]);
        await events.flush();

        const { rows } = await db.exec(
            "SELECT data->>'ref' AS ref, CAST(ts AS VARCHAR) AS ts FROM json_events ORDER BY ref",
        );
        expect(String((rows[0] as any).ts).startsWith("2026-10-01")).toBe(true);
        expect(String((rows[1] as any).ts).startsWith("2026-10-02")).toBe(true);

    }, 60_000);

    it("refuses to write into a table that is not a data table", async () => {
        // A fresh attach: the table is created on the server after the shared
        // client's catalog snapshot, so only a new client sees it.
        await serverDb.exec("CREATE TABLE json_bad (prix DOUBLE)");
        const db = new DuckdbQuackInstance({ url: serverUrl, token: TOKEN });
        const bad = await db.table("json_bad");

        await expect(bad.ingest([{ prix: 1 }])).rejects.toThrow(/not a data table/);

        await db.close();
    }, 60_000);

    it("runs every statement on the Quack server by default", async () => {
        const db = defaultDb;

        // No option: on an attached instance, the server is where it runs.
        const aggregate = await db.exec("SELECT COUNT(*) AS n FROM hello");
        expect(aggregate.rows).toEqual([{ n: "1" }]);

        // The remote alias only exists on the client, so the server does not know it.
        await expect(db.exec("SELECT * FROM quack.hello")).rejects.toThrow(/does not exist/i);

        // Bound values are the one client path (the server only receives SQL text).
        const bound = await db.exec("SELECT $1::INT AS v", { values: [42] });
        expect(bound.rows).toEqual([{ v: 42 }]);

    }, 60_000);

    it("scopes the secret to the server, and inlines bound values", async () => {
        const db = defaultDb;
        const { connection } = await db.raw();

        // The token is pinned to this server, not usable for any quack URI.
        const secrets = (await connection.runAndReadAll(
            `SELECT name, scope FROM duckdb_secrets() WHERE name = 'anteros_quack'`,
        )).getRowObjectsJson() as Array<{ scope: string[] }>;
        expect(secrets[0]?.scope).toContain(serverUrl);

        // Quack 2.0 cannot bind parameters on an attached catalog: they are inlined,
        // escaped, and a placeholder inside a string literal is left alone.
        const inlined = await db.exec("SELECT $1 AS v, length('$1') AS untouched", ["a'b"]);
        expect(inlined.rows).toEqual([{ v: "a'b", untouched: "2" }]);

        // `E'…'` is an escape string: `\'` does not end it, so the `$1` inside stays.
        const escaped = await db.exec(`SELECT E'it\\'s $1' AS s`, ["X"]);
        expect(escaped.rows).toEqual([{ s: "it's $1" }]);

        // Block comments nest in DuckDB: the `$1` inside the outer one is not a placeholder.
        const commented = await db.exec("SELECT 1 /* outer /* inner */ still comment $1 */ + 2 AS n", [5]);
        expect(commented.rows).toEqual([{ n: 3 }]);

        await db.createTable("inline_probe", [{ name: "v", type: "string" }]);
        await db.exec("INSERT INTO inline_probe VALUES ($1)", ["l'apostrophe"]);
        const seen = await serverDb.exec("SELECT v FROM inline_probe");
        expect(seen.rows).toEqual([{ v: "l'apostrophe" }]);
    }, 60_000);

    it("builds and searches a full-text index on the remote", async () => {
        const db = defaultDb;
        await db.createTable("fts_remote_docs", [
            { name: "document_identifier", type: "string", primaryKey: true },
            { name: "text_content", type: "string" },
            { name: "author", type: "string" },
        ]);
        await db.ingest({
            table: "fts_remote_docs",
            rows: [
                { document_identifier: "doc1", text_content: "The mallard is a dabbling duck.", author: "Hannes Mühleisen" },
                { document_identifier: "doc2", text_content: "The cat is a small carnivorous mammal.", author: "Laurens Kuiper" },
            ],
        });
        await db.flush();

        const info = await db.createFtsIndex(`${db.alias}.fts_remote_docs`, {
            id: "document_identifier",
            fields: ["text_content", "author"],
            stemmer: "english",
            incremental: true,
        });
        expect(info).toEqual({ table: "fts_remote_docs", index: "fts_main_fts_remote_docs" });

        const byText = await db.searchFts(`${db.alias}.fts_remote_docs`, "small cats", { id: "document_identifier" });
        expect(byText.rows.map((row) => row.document_identifier)).toEqual(["doc2"]);
        expect(Number(byText.rows[0]!.score)).toBeGreaterThan(0);

        const byAuthor = await db.searchFts("fts_remote_docs", "Muhleisen", {
            id: "document_identifier",
            fields: "author",
            select: ["document_identifier"],
            limit: 5,
        });
        expect(byAuthor.rows.map((row) => row.document_identifier)).toEqual(["doc1"]);

        // The index is incremental: a row ingested afterwards is searchable.
        await db.ingest({
            table: "fts_remote_docs",
            rows: [{ document_identifier: "doc3", text_content: "The swan is an aquatic bird.", author: "Alice" }],
        });
        await db.flush();
        expect((await db.searchFts("fts_remote_docs", "swan", { id: "document_identifier" }))
            .rows.map((row) => row.document_identifier)).toEqual(["doc3"]);

        expect((await db.dropFtsIndex("fts_remote_docs")).dropped).toBe(true);
    }, 120_000);

    it("builds and searches an HNSW index on the remote", async () => {
        const db = defaultDb;
        await db.createTable("vss_remote_vecs", [
            { name: "id", type: "string", primaryKey: true },
            { name: "vec", type: "FLOAT[3]" },
        ]);
        await db.ingest({
            table: "vss_remote_vecs",
            rows: [
                { id: "v1", vec: [1, 0, 0] },
                { id: "v2", vec: [0, 1, 0] },
                { id: "v3", vec: [0, 0, 1] },
                { id: "v4", vec: [1, 1, 0] },
            ],
        });
        await db.flush();

        const info = await db.createVssIndex(`${db.alias}.vss_remote_vecs`, {
            column: "vec",
            metric: "cosine",
        });
        expect(info).toEqual({ table: "vss_remote_vecs", index: "vss_vss_remote_vecs_vec", metric: "cosine" });

        const { rows } = await db.searchVss("vss_remote_vecs", [1, 0, 0], {
            column: "vec",
            metric: "cosine",
            limit: 2,
        });
        expect(rows.map((row) => row.id)).toEqual(["v1", "v4"]);

        expect(await db.dropVssIndex("vss_remote_vecs", { column: "vec" })).toMatchObject({ dropped: true });
    }, 120_000);

    it("keeps session variables on the Quack server across exec", async () => {
        const db = defaultDb;

        await db.setVar("remote_var", 30);
        expect(await db.getVar("remote_var")).toBe(30);
        expect((await db.exec("SELECT 20 + $remote_var AS total")).rows).toEqual([{ total: 50 }]);
        expect((await db.listVars()).find((variable) => variable.name === "remote_var"))
            .toMatchObject({ value: "30", type: "INTEGER" });

        await db.resetVar("remote_var");
        expect(await db.getVar("remote_var")).toBeNull();

        // A client-side variable is left to DuckDB even when other named values
        // are inlined (the client engine resolves `$client_var`).
        await db.exec("SET VARIABLE client_var = 7", []);
        expect((await db.exec("SELECT $client_var AS v, $p AS p", { p: 1 })).rows)
            .toEqual([{ v: 7, p: 1 }]);
        await expect(db.exec("SELECT $not_set AS v", { p: 1 }))
            .rejects.toThrow(/Values were not provided/i);
    }, 60_000);

    it("selects a database on the server with `db`", async () => {
        const directory = await mkdtemp(join(tmpdir(), "quack-database-"));
        const file = join(directory, "POROAWA.duckdb");

        const seed = new DuckdbQuackInstance({ dbPath: file });
        await seed.createTable("orders", [{ name: "v", type: "string" }]);
        await seed.ingest({ table: "orders", rows: [{ v: "poro" }] });
        await seed.flush();
        await seed.close();

        try {
            await serverDb.exec(`ATTACH '${file}' AS POROAWA`);

            // Without `db`, the server's default database is used.
            const defaultClient = new DuckdbQuackInstance({ url: serverUrl, token: TOKEN });
            expect((await defaultClient.exec("SELECT current_database() AS d")).rows).toEqual([{ d: "memory" }]);
            await defaultClient.close();

            const db = new DuckdbQuackInstance({
                url: serverUrl,
                token: TOKEN,
                db: "POROAWA",
            });

            expect((await db.exec("SELECT current_database() AS d")).rows).toEqual([{ d: "POROAWA" }]);
            expect((await db.exec("SELECT v FROM orders")).rows).toEqual([{ v: "poro" }]);

            await db.createTable("created_on_poro", [{ name: "x", type: "string" }]);
            await db.ingest({ table: "orders", rows: [{ v: "second" }] });
            await db.flush();

            expect((await db.listTables()).sort()).toEqual(["created_on_poro", "orders"]);
            expect((await serverDb.exec("SELECT v FROM POROAWA.orders ORDER BY v")).rows)
                .toEqual([{ v: "poro" }, { v: "second" }]);
            await db.close();

            const bad = new DuckdbQuackInstance({ url: serverUrl, token: TOKEN, db: "NOPE" });
            await expect(bad.connect()).rejects.toThrow(/Cannot select database 'NOPE'/);
        } finally {
            await serverDb.exec("DETACH POROAWA").catch(() => {});
            await rm(directory, { recursive: true, force: true });
        }
    }, 120_000);

    it("runs a transaction on the Quack server", async () => {
        const db = defaultDb;
        await db.createTable("tx_remote", [
            { name: "id", type: "string" },
            { name: "v", type: "INTEGER" },
        ]);

        try {
            await db.transaction(async (tx) => {
                await tx.exec("INSERT INTO tx_remote VALUES ($1, $2)", ["a", 1]);
                // Snapshot isolation: another client does not see the open row.
                expect((await serverDb.exec("SELECT count(*) AS n FROM tx_remote")).rows).toEqual([{ n: "0" }]);
            });
            expect((await serverDb.exec("SELECT count(*) AS n FROM tx_remote")).rows).toEqual([{ n: "1" }]);

            await expect(db.transaction(async (tx) => {
                await tx.exec("INSERT INTO tx_remote VALUES ($1, $2)", ["b", 2]);
                throw new Error("abort");
            })).rejects.toThrow("abort");
            expect((await serverDb.exec("SELECT count(*) AS n FROM tx_remote")).rows).toEqual([{ n: "1" }]);

            // `ingest` joins the server transaction when the table exists.
            await expect(db.transaction(async () => {
                await db.ingest({ table: "tx_remote", rows: [{ id: "c", v: 3 }] });
                expect((await serverDb.exec("SELECT count(*) AS n FROM tx_remote")).rows).toEqual([{ n: "1" }]);
                throw new Error("abort-ingest");
            })).rejects.toThrow("abort-ingest");
            expect((await serverDb.exec("SELECT count(*) AS n FROM tx_remote")).rows).toEqual([{ n: "1" }]);

            // A table that does not exist cannot be created inside the transaction.
            await expect(db.transaction(async () => {
                await db.ingest({ table: "tx_missing", rows: [{ id: "x" }] });
            })).rejects.toThrow(/existing table/);
            expect((await db.listTables()).includes("tx_missing")).toBe(false);

            // `update` joins the transaction too.
            await db.exec('CREATE TABLE tx_docs ("data" JSON, "ts" TIMESTAMP)');
            await db.exec(`INSERT INTO tx_docs VALUES (CAST('{"ref":"A-1","v":1}' AS JSON), now())`);
            await expect(db.transaction(async () => {
                expect(await db.update({
                    table: "tx_docs",
                    where: "data->>'ref' = 'A-1'",
                    set: { v: 2 },
                })).toEqual({ table: "tx_docs", updated: 1 });
                throw new Error("abort-update");
            })).rejects.toThrow("abort-update");
            expect((await serverDb.exec("SELECT data->>'v' AS v FROM tx_docs")).rows).toEqual([{ v: "1" }]);

            // An `upsert` insert joins it too.
            await expect(db.transaction(async () => {
                expect(await db.update({
                    table: "tx_docs",
                    where: "data->>'ref' = 'A-99'",
                    set: { ref: "A-99", v: 9 },
                    upsert: true,
                })).toEqual({ table: "tx_docs", updated: 0, inserted: 1 });
                throw new Error("abort-upsert");
            })).rejects.toThrow("abort-upsert");
            expect((await serverDb.exec("SELECT count(*) AS n FROM tx_docs WHERE data->>'ref' = 'A-99'")).rows)
                .toEqual([{ n: "0" }]);
        } finally {
            await db.deleteTable("tx_remote").catch(() => {});
            await db.deleteTable("tx_docs").catch(() => {});
        }
    }, 120_000);

    it("updates matching documents with a JSON merge patch", async () => {
        const db = defaultDb;
        const docs = await db.table("docs_update");
        await docs.ingest([
            { ref: "A-1", zone: "A" },
            { ref: "A-2", zone: "B" },
        ]);
        await docs.flush();

        // Through the table handle…
        const { updated } = await docs.update("data->>'ref' = 'A-1'", { zone: "Z", prix: 42 });
        expect(updated).toBe(1);

        // …and through the instance shorthand, one options object.
        expect(await db.update({
            table: "docs_update",
            where: "data->>'ref' = 'A-2'",
            set: { note: "via instance" },
        })).toEqual({
            table: "docs_update",
            updated: 1,
        });

        const { rows } = await db.exec(
            `SELECT data->>'ref' AS ref, data->>'zone' AS zone, data->>'prix' AS prix, data->>'note' AS note
               FROM docs_update ORDER BY ref`,
        );
        expect(rows).toEqual([
            { ref: "A-1", zone: "Z", prix: "42", note: null },
            { ref: "A-2", zone: "B", prix: null, note: "via instance" },
        ]);

        // `where` is mandatory — without it every document would be patched.
        await expect(docs.update("   ", { zone: "Z" })).rejects.toThrow(/needs `where`/i);
        await expect(db.update({ table: "docs_update", where: " ", set: { zone: "Z" } }))
            .rejects.toThrow(/needs `where`/i);
        await expect(db.update({ table: "docs_update", set: { zone: "Z" } } as any))
            .rejects.toThrow(/needs `where`/i);
        await expect(db.update({ table: "docs_update", where: ["a"] as any, set: { zone: "Z" } }))
            .rejects.toThrow(/needs `where`/i);

        // So is `set` — anything that is not an object has nothing to merge.
        await expect(db.update({ table: "docs_update", where: "1 = 1", set: null as any }))
            .rejects.toThrow(/set/i);
        await expect(db.update({ table: "docs_update", where: "1 = 1", set: ["zone"] as any }))
            .rejects.toThrow(/set/i);

    }, 60_000);

    it("upserts a document when the filter matches nothing", async () => {
        const db = defaultDb;
        const docs = await db.table("docs_upsert");
        await docs.ingest([{ ref: "A-1", zone: "A" }]);
        await docs.flush();

        // A match patches, as usual.
        expect(await db.update({
            table: "docs_upsert",
            where: "data->>'ref' = 'A-1'",
            set: { zone: "Z" },
            upsert: true,
        })).toEqual({ table: "docs_upsert", updated: 1 });

        // No match → `set` becomes the new document.
        expect(await db.update({
            table: "docs_upsert",
            where: "data->>'ref' = 'A-9'",
            set: { ref: "A-9", zone: "new", total: 7 },
            upsert: true,
        })).toEqual({ table: "docs_upsert", updated: 0, inserted: 1 });

        expect((await db.exec(
            "SELECT data->>'ref' AS ref, data->>'zone' AS zone, CAST(data->>'total' AS INTEGER) AS total FROM docs_upsert WHERE data->>'ref' = 'A-9'",
        )).rows).toEqual([{ ref: "A-9", zone: "new", total: 7 }]);

        // A second call finds the row: it patches, and does not duplicate it.
        expect(await db.update({
            table: "docs_upsert",
            where: "data->>'ref' = 'A-9'",
            set: { zone: "again" },
            upsert: true,
        })).toEqual({ table: "docs_upsert", updated: 1 });
        expect((await db.exec("SELECT count(*) AS n FROM docs_upsert WHERE data->>'ref' = 'A-9'")).rows)
            .toEqual([{ n: "1" }]);

        // Without `upsert`, a miss writes nothing.
        expect(await db.update({
            table: "docs_upsert",
            where: "data->>'ref' = 'A-10'",
            set: { ref: "A-10" },
        })).toEqual({ table: "docs_upsert", updated: 0 });
        expect((await db.exec("SELECT count(*) AS n FROM docs_upsert WHERE data->>'ref' = 'A-10'")).rows)
            .toEqual([{ n: "0" }]);

        await db.deleteTable("docs_upsert").catch(() => {});
    }, 60_000);

    it("runs write batches on the Quack server", async () => {
        const db = defaultDb;
        const docs = await db.table("docs_batch");
        await docs.ingest([{ ref: "A-1", total: 1 }]);
        await docs.flush();

        try {
            expect(await db.update([
                { table: "docs_batch", where: "data->>'ref' = 'A-1'", set: { total: 2 } },
                { table: "docs_batch", where: "data->>'ref' = 'A-2'", set: { ref: "A-2" }, upsert: true },
            ])).toEqual([
                { table: "docs_batch", updated: 1 },
                { table: "docs_batch", updated: 0, inserted: 1 },
            ]);

            // Both writes went to the server.
            expect((await serverDb.exec("SELECT count(*) AS n FROM docs_batch")).rows).toEqual([{ n: "2" }]);

            // A failure rolls the batch back on the server too.
            await expect(db.update([
                { table: "docs_batch", where: "data->>'ref' = 'A-1'", set: { total: 99 } },
                { table: "docs_batch", where: "data->>'ref' = 'A-3'", set: null as any },
            ])).rejects.toThrow(/set/i);
            expect((await serverDb.exec("SELECT CAST(data->>'total' AS INTEGER) AS total FROM docs_batch WHERE data->>'ref' = 'A-1'")).rows)
                .toEqual([{ total: 2 }]);

            // `replace` and `delete` take a batch the same way.
            expect(await db.replace([
                { table: "docs_batch", where: "data->>'ref' = 'A-1'", set: { ref: "A-1", total: 5 } },
                { table: "docs_batch", where: "data->>'ref' = 'A-2'", set: { ref: "A-2" } },
            ])).toEqual([
                { table: "docs_batch", replaced: 1 },
                { table: "docs_batch", replaced: 1 },
            ]);
            expect(await db.delete([
                { table: "docs_batch", where: "data->>'ref' = 'A-1'" },
                { table: "docs_batch", where: "data->>'ref' = 'A-2'" },
            ])).toEqual([
                { table: "docs_batch", deleted: 1 },
                { table: "docs_batch", deleted: 1 },
            ]);
            expect((await serverDb.exec("SELECT count(*) AS n FROM docs_batch")).rows).toEqual([{ n: "0" }]);
        } finally {
            await db.deleteTable("docs_batch").catch(() => {});
        }
    }, 120_000);

    it("purges old rows on the Quack server", async () => {
        const db = defaultDb;
        await db.exec("CREATE TABLE ttl_remote (id VARCHAR, ts TIMESTAMP)");
        await db.exec(`INSERT INTO ttl_remote VALUES ('old', now() - INTERVAL 40 DAY), ('new', now())`);

        try {
            expect(await db.purge({ table: "ttl_remote", column: "ts", ttl: "30d" }))
                .toEqual({ table: "ttl_remote", deleted: 1 });
            expect((await serverDb.exec("SELECT id FROM ttl_remote")).rows).toEqual([{ id: "new" }]);
        } finally {
            await db.deleteTable("ttl_remote").catch(() => {});
        }
    }, 60_000);

    it("replaces the whole document of matching rows", async () => {
        const db = defaultDb;
        const docs = await db.table("docs_replace");
        await docs.ingest([
            { ref: "A-1", zone: "A", prix: 10 },
            { ref: "A-2", zone: "B", prix: 20 },
        ]);
        await docs.flush();

        const { replaced } = await docs.replace("data->>'ref' = 'A-2'", { ref: "A-2", zone: "R" });
        expect(replaced).toBe(1);

        // The instance shorthand does the same — one options object.
        expect(await db.replace({
            table: "docs_replace",
            where: "data->>'ref' = 'A-1'",
            set: { ref: "A-1" },
        })).toEqual({
            table: "docs_replace",
            replaced: 1,
        });

        const { rows } = await db.exec(
            "SELECT data->>'ref' AS ref, data->>'zone' AS zone, data->>'prix' AS prix FROM docs_replace ORDER BY ref",
        );
        // Each replaced document is exactly the object it was given.
        expect(rows).toEqual([
            { ref: "A-1", zone: null, prix: null },
            { ref: "A-2", zone: "R", prix: null },
        ]);

        await expect(docs.replace("", { ref: "X" })).rejects.toThrow(/needs `where`/i);
        await expect(db.replace({ table: "docs_replace", where: " ", set: { ref: "X" } }))
            .rejects.toThrow(/needs `where`/i);
        await expect(db.replace({ table: "docs_replace", set: { ref: "X" } } as any))
            .rejects.toThrow(/needs `where`/i);
        await expect(db.replace({ table: "docs_replace", where: {}, set: { ref: "X" } } as any))
            .rejects.toThrow(/needs `where`/i);
        await expect(db.replace({ table: "docs_replace", where: "1 = 1", set: null as any }))
            .rejects.toThrow(/set/i);
        await expect(db.replace({ table: "docs_replace", where: "1 = 1", set: ["a"] as any }))
            .rejects.toThrow(/set/i);

    }, 60_000);

    it("deletes matching documents — through the table and the instance", async () => {
        const db = defaultDb;
        const docs = await db.table("docs_delete");
        await docs.ingest([{ ref: "A-1" }, { ref: "A-2" }, { ref: "A-3" }]);
        await docs.flush();

        expect(await docs.delete("data->>'ref' = 'A-2'")).toEqual({ table: "docs_delete", deleted: 1 });
        expect(await db.delete({ table: "docs_delete", where: "data->>'ref' = 'A-3'" }))
            .toEqual({ table: "docs_delete", deleted: 1 });

        const { rows } = await db.exec("SELECT data->>'ref' AS ref FROM docs_delete ORDER BY ref");
        expect(rows).toEqual([{ ref: "A-1" }]);

        // `where` is mandatory here too.
        await expect(docs.delete(" ")).rejects.toThrow(/needs `where`/i);
        await expect(db.delete({ table: "docs_delete", where: "" })).rejects.toThrow(/needs `where`/i);
        await expect(db.delete({ table: "docs_delete", where: undefined as any }))
            .rejects.toThrow(/needs `where`/i);
        await expect(db.delete({ table: "docs_delete", where: ["a"] as any }))
            .rejects.toThrow(/needs `where`/i);
        await expect(db.delete({ table: "docs_delete" } as any)).rejects.toThrow(/needs `where`/i);

    }, 60_000);

    it("refuses `readOnly` — Quack 2.0 ignores READ_ONLY on ATTACH", async () => {
        // Accepting the flag while writes still land would be a false promise.
        expect(() => new DuckdbQuackInstance({ url: serverUrl, token: TOKEN, readOnly: true }))
            .toThrow(/READ_ONLY/i);
    });

    it("fails loudly — and fast — on an unreachable server", async () => {
        const db = new DuckdbQuackInstance({ url: "quack:127.0.0.1:1", token: TOKEN });
        await expect(db.connect()).rejects.toThrow(/cannot attach the quack remote/i);
    }, 60_000);

    it("refuses a remote with no token", async () => {
        const previous = process.env.DUCKDB_QUACK_TOKEN;
        delete process.env.DUCKDB_QUACK_TOKEN;

        const db = new DuckdbQuackInstance({ url: serverUrl });
        await expect(db.connect()).rejects.toThrow(/no token/i);

        if (previous !== undefined) process.env.DUCKDB_QUACK_TOKEN = previous;
    }, 60_000);

    it("takes the token from DUCKDB_QUACK_TOKEN when none is passed", async () => {
        const previous = process.env.DUCKDB_QUACK_TOKEN;
        process.env.DUCKDB_QUACK_TOKEN = TOKEN;

        const db = new DuckdbQuackInstance({ url: serverUrl });
        const { rows } = await db.exec("SELECT * FROM hello");
        expect(rows).toEqual([{ s: "world" }]);
        await db.close();

        if (previous === undefined) delete process.env.DUCKDB_QUACK_TOKEN;
        else process.env.DUCKDB_QUACK_TOKEN = previous;
    }, 60_000);

    it("reports the error class it throws", async () => {
        const db = new DuckdbQuackInstance();
        try {
            await db.exec("SELECT * FROM nowhere");
            throw new Error("should have thrown");
        } catch (err) {
            expect(err).toBeInstanceOf(DuckdbQuackError);
            expect((err as DuckdbQuackError).code).toBe("DUCKDB_ERROR");
        }
        await db.close();
    });
});

// ─── The other side: starting a server ────────────────────────────────────

describe("@anteros/duckdb — Quack server", () => {
    it("defaults to Quack's own port, bound to localhost", () => {
        const own = new DuckdbQuackServer({ token: "secret" });

        expect(own.port).toBe(DEFAULT_PORT);
        expect(own.host).toBe("127.0.0.1");
        expect(own.url).toBe(`quack:127.0.0.1:${DEFAULT_PORT}`);
        expect(own.token).toBe("secret");
        expect(own.dbPath).toBeUndefined();          // nothing is persisted
        expect(own.isRunning).toBe(false);
    });

    it("takes a host and a port", () => {
        const own = new DuckdbQuackServer({ token: "secret", host: "0.0.0.0", port: 9999 });
        expect(own.url).toBe("quack:0.0.0.0:9999");
    });

    it("refuses a server without a token", () => {
        expect(() => new DuckdbQuackServer({ token: "   " })).toThrow(/needs a token/i);
        expect(() => new DuckdbQuackServer({} as any)).toThrow(/needs a token/i);
    });

    it("refuses a token shorter than 4 characters — Quack's own rule", () => {
        expect(() => new DuckdbQuackServer({ token: "abc" })).toThrow(/at least 4 characters/i);
        expect(new DuckdbQuackServer({ token: "abcd" }).token).toBe("abcd");
    });

    it("refuses a TLS configuration that cannot be served", () => {
        // A certificate without its key is a half-configured server.
        expect(() => new DuckdbQuackServer({ token: "abcd", sslCertFile: "/tmp/cert.pem" }))
            .toThrow(/go together/i);
        // Plain HTTP has nowhere to put a certificate.
        expect(() => new DuckdbQuackServer({
            token: "abcd",
            disableSsl: true,
            sslCertFile: "/tmp/cert.pem",
            sslKeyFile: "/tmp/key.pem",
        })).toThrow(/plain-HTTP/i);
    });

    it("serves its own tables to a client, and cuts it off when stopped", async () => {
        const own = new DuckdbQuackServer({ port: freePort(), token: "own-token" });
        await own.start();
        expect(own.isRunning).toBe(true);

        // The server owns the data: it builds it with the very same methods.
        await own.db.createTable("orders");
        await own.db.ingest({ table: "orders", rows: [{ id: "o-1", data: { total: 42 } }] });
        await own.db.flush();

        const client = new DuckdbQuackInstance({ url: own.url, token: "own-token" });
        const { connection } = await client.raw();
        const reader = await connection.runAndReadAll("SELECT id FROM quack.orders");
        expect(reader.getRowObjectsJson()).toEqual([{ id: "o-1" }]);
        await client.close();

        await own.stop();
        expect(own.isRunning).toBe(false);

        // The listening socket went with the instance: nobody attaches any more.
        const late = new DuckdbQuackInstance({ url: own.url, token: "own-token" });
        await expect(late.connect()).rejects.toThrow(/cannot attach the quack remote/i);
    }, 90_000);

    it("runs a transaction on the server's own instance", async () => {
        const own = new DuckdbQuackServer({ port: freePort(), token: "own-tx" });
        await own.start();
        const shape = [
            { name: "id", type: "string" },
            { name: "v", type: "INTEGER" },
        ];
        try {
            // The table can be created inside the transaction: same local connection.
            await expect(own.db.transaction(async () => {
                await own.db.ingest({ table: "own_tx", rows: [{ id: "a", v: 1 }], columns: shape });
                throw new Error("abort-create");
            })).rejects.toThrow("abort-create");
            expect((await own.db.listTables()).includes("own_tx")).toBe(false);

            await own.db.transaction(async () => {
                await own.db.ingest({ table: "own_tx", rows: [{ id: "a", v: 1 }], columns: shape });
            });
            expect((await own.db.exec("SELECT count(*) AS n FROM own_tx")).rows).toEqual([{ n: "1" }]);

            await own.db.exec('CREATE TABLE own_docs ("data" JSON, "ts" TIMESTAMP)');
            await own.db.exec(`INSERT INTO own_docs VALUES (CAST('{"ref":"A-1","v":1}' AS JSON), now())`);
            await expect(own.db.transaction(async () => {
                await own.db.update({ table: "own_docs", where: "data->>'ref' = 'A-1'", set: { v: 2 } });
                throw new Error("abort-update");
            })).rejects.toThrow("abort-update");
            expect((await own.db.exec("SELECT data->>'v' AS v FROM own_docs")).rows).toEqual([{ v: "1" }]);

            // A client transaction does not take the server's own instance hostage.
            const client = new DuckdbQuackInstance({ url: own.url, token: "own-tx" });
            await client.connect();
            try {
                await expect(client.transaction(async (tx) => {
                    await tx.exec("INSERT INTO own_tx VALUES ($1, $2)", ["b", 2]);
                    await own.db.ingest({ table: "own_tx", rows: [{ id: "c", v: 3 }] });
                    throw new Error("abort-client");
                })).rejects.toThrow("abort-client");
                expect((await own.db.exec("SELECT id FROM own_tx ORDER BY id")).rows)
                    .toEqual([{ id: "a" }, { id: "c" }]);
            } finally {
                await client.close();
            }
        } finally {
            await own.stop();
        }
    }, 120_000);

    it("keeps the process alive without a keep-alive of its own", async () => {
        const proc = Bun.spawn(["bun", join(import.meta.dir, "fixtures", "quack-idle.ts")], {
            cwd: import.meta.dir,
            env: { ...process.env, QUACK_TEST_PORT: String(freePort()), QUACK_TEST_TOKEN: "idle-token" },
            stdout: "pipe",
            stderr: "pipe",
        });

        try {
            const reader = (proc.stdout as ReadableStream).getReader();
            const decoder = new TextDecoder();
            let output = "";

            while (!output.includes("READY")) {
                const chunk = await reader.read();
                if (chunk.done) break;
                output += decoder.decode(chunk.value);
            }
            expect(output).toContain("READY quack:");

            // The fixture has no `setInterval`: without the library's timer, Bun
            // would exit here (nothing else keeps the event loop alive).
            await Bun.sleep(1200);
            expect(proc.exitCode).toBeNull();
        } finally {
            proc.kill();
        }
    }, 60_000);

    it("starts twice without serving twice", async () => {
        const own = new DuckdbQuackServer({ port: freePort(), token: "twice" });
        await own.start();
        await expect(own.start()).resolves.toBe(own);
        await expect(own.stop()).resolves.toBeUndefined();
        await expect(own.stop()).resolves.toBeUndefined();
    }, 60_000);
});

describe("@anteros/duckdb — Quack server: options", () => {
    it("keeps the data in a file when it is given a dbPath", async () => {
        const directory = await mkdtemp(join(tmpdir(), "quack-"));
        const file = join(directory, "analytics.duckdb");

        // A server with no `dbPath` keeps nothing; this is what a `dbPath` buys.
        const first = new DuckdbQuackServer({ port: freePort(), token: "own-token", dbPath: file });
        expect(first.dbPath).toBe(file);
        await first.start();
        await first.db.createTable("orders");
        await first.db.ingest({ table: "orders", rows: [{ id: "o-1", data: { total: 42 } }] });
        await first.db.flush();
        await first.stop();

        // A brand new server, on the same file — the table is still there.
        const second = new DuckdbQuackServer({ port: freePort(), token: "own-token", dbPath: file });
        await second.start();
        const { rows } = await second.db.exec(`SELECT id, data FROM "orders"`);
        expect(rows).toEqual([{ id: "o-1", data: '{"total":42}' }]);
        await second.stop();

        await rm(directory, { recursive: true, force: true });
    }, 120_000);

    it("creates the folders of a new dbPath", async () => {
        const directory = await mkdtemp(join(tmpdir(), "quack-"));
        const file = join(directory, "nested", "deeper", "analytics.duckdb");

        const own = new DuckdbQuackServer({ port: freePort(), token: "own-token", dbPath: file });
        await own.start();
        try {
            await own.db.exec("CREATE TABLE t AS SELECT 1 AS n");
            expect(await Bun.file(file).exists()).toBe(true);
        } finally {
            await own.stop();
            await rm(directory, { recursive: true, force: true });
        }
    }, 60_000);

    it("applies the settings it was given, readable back", async () => {
        const own = new DuckdbQuackServer({
            port: freePort(),
            token: "own-token",
            targetBatchBytes: 1048576,
            identity: { name: "analytics-1", region: "eu-west-3" },
        });
        await own.start();

        const batch = (await own.db.exec("SELECT current_setting('quack_target_batch_bytes') AS v")).rows;
        expect(Number(batch[0]!.v)).toBe(1048576);

        const me = (await own.db.exec("SELECT * FROM whoami()")).rows;
        expect(me[0]!.name).toBe("analytics-1");
        expect(me[0]!.region).toBe("eu-west-3");

        // What `quack_serve` actually bound, not a recomputation from the options.
        expect(own.listenUri).toBe(`quack:127.0.0.1:${own.port}`);
        expect(own.listenUrl).toBe(`http://127.0.0.1:${own.port}`);

        await own.stop();
        expect(own.listenUrl).toBeUndefined();
    }, 60_000);

    it("passes DuckDB and Quack settings through, typed or not", async () => {
        const own = new DuckdbQuackServer({
            port: freePort(),
            token: "own-token",
            settings: {
                threads: 2,
                default_null_order: "NULLS_LAST",
                quack_server_max_connections: 512,
                quack_enable_reconnects: true,
            },
        });
        await own.start();
        try {
            const { rows } = await own.db.exec(
                `SELECT current_setting('threads') AS threads,
                        current_setting('default_null_order') AS ordering,
                        current_setting('quack_server_max_connections') AS connections,
                        current_setting('quack_enable_reconnects') AS reconnects`,
            );
            expect(rows).toEqual([{
                threads: "2",
                ordering: "NULLS_LAST",
                connections: "512",
                reconnects: true,
            }]);
        } finally {
            await own.stop();
        }
    }, 60_000);

    it("builds declared full-text indexes before it starts serving", async () => {
        const directory = await mkdtemp(join(tmpdir(), "quack-fts-"));
        const file = join(directory, "docs.duckdb");

        const seeder = new DuckdbQuackInstance({ dbPath: file });
        await seeder.createTable("documents", [
            { name: "document_identifier", type: "string", primaryKey: true },
            { name: "text_content", type: "string" },
        ]);
        await seeder.ingest({
            table: "documents",
            rows: [
                { document_identifier: "doc1", text_content: "The mallard is a dabbling duck." },
                { document_identifier: "doc2", text_content: "The cat is a small carnivorous mammal." },
            ],
        });
        await seeder.flush();
        await seeder.close();

        const own = new DuckdbQuackServer({
            port: freePort(),
            token: "own-token",
            dbPath: file,
            ftsIndexes: [
                { table: "documents", id: "document_identifier", fields: ["text_content"], stemmer: "english" },
            ],
        });
        await own.start();

        const client = new DuckdbQuackInstance({ url: own.url, token: "own-token" });
        const { rows } = await client.searchFts("documents", "small cats", { id: "document_identifier" });
        expect(rows.map((row) => row.document_identifier)).toEqual(["doc2"]);
        await client.close();
        await own.stop();

        // A restart with `overwrite: false` keeps the existing index.
        const again = new DuckdbQuackServer({
            port: freePort(),
            token: "own-token",
            dbPath: file,
            ftsIndexes: [
                { table: "documents", id: "document_identifier", fields: ["text_content"], overwrite: false },
            ],
        });
        await again.start();
        const againClient = new DuckdbQuackInstance({ url: again.url, token: "own-token" });
        expect((await againClient.searchFts("documents", "small cats", { id: "document_identifier" }))
            .rows.map((row) => row.document_identifier)).toEqual(["doc2"]);
        await againClient.close();
        await again.stop();

        await rm(directory, { recursive: true, force: true });
    }, 120_000);

    it("builds declared vector indexes before it starts serving", async () => {
        const directory = await mkdtemp(join(tmpdir(), "quack-vss-server-"));
        const file = join(directory, "vecs.duckdb");

        const seeder = new DuckdbQuackInstance({ dbPath: file });
        await seeder.createTable("vecs", [
            { name: "id", type: "string", primaryKey: true },
            { name: "vec", type: "FLOAT[3]" },
        ]);
        await seeder.ingest({ table: "vecs", rows: [{ id: "v1", vec: [1, 0, 0] }, { id: "v2", vec: [0, 1, 0] }] });
        await seeder.flush();
        await seeder.close();

        const own = new DuckdbQuackServer({
            port: freePort(),
            token: "own-token",
            dbPath: file,
            vssIndexes: [{ table: "vecs", column: "vec", metric: "cosine" }],
        });
        await own.start();

        const client = new DuckdbQuackInstance({ url: own.url, token: "own-token" });
        const { rows } = await client.searchVss("vecs", [1, 0, 0], { column: "vec", metric: "cosine", limit: 1 });
        expect(rows.map((row) => row.id)).toEqual(["v1"]);
        await client.close();
        await own.stop();

        await rm(directory, { recursive: true, force: true });
    }, 180_000);

    it("accepts what a client from outside the machine needs", async () => {
        // A non-loopback bind is not enough: `allow_other_hostname` lifts the
        // Host-header check, `disable_ssl` serves plain HTTP when the client asks
        // for it. The point here is that both are accepted and served.
        const own = new DuckdbQuackServer({
            port: freePort(),
            token: "own-token",
            host: "0.0.0.0",
            allowOtherHostname: true,
            disableSsl: true,
        });
        await own.start();

        // A remote client would use the server's real address; from here, loopback.
        const client = new DuckdbQuackInstance({ url: `quack:127.0.0.1:${own.port}`, token: "own-token", disableSsl: true });
        const { rows } = await client.exec("SELECT 1 AS ok");
        expect(rows).toEqual([{ ok: 1 }]);

        await client.close();
        await own.stop();
    }, 60_000);
});

// ─── Debug logging ────────────────────────────────────────────────────────

describe("debug logging", () => {
    it("logs operations and failures when debug is on", async () => {
        const debug = spyOn(console, "debug").mockImplementation(() => { });
        const error = spyOn(console, "error").mockImplementation(() => { });
        const db = new DuckdbQuackInstance({ debug: true });
        try {
            await db.exec("SELECT 1 AS ok");
            await expect(db.exec("SELECT * FROM does_not_exist")).rejects.toThrow();

            const lines = debug.mock.calls.map((call) => call.map(render).join(" "));
            expect(lines.some((line) => line.includes("[duckdb] open"))).toBe(true);
            expect(lines.some((line) => line.includes("[duckdb] client") && line.includes("SELECT 1 AS ok"))).toBe(true);
            expect(error.mock.calls.map((call) => JSON.stringify(call)).join(" ")).toContain("client failed");
        } finally {
            debug.mockRestore();
            error.mockRestore();
            await db.close();
        }
    }, 60_000);

    it("stays silent without debug", async () => {
        const debug = spyOn(console, "debug").mockImplementation(() => { });
        const error = spyOn(console, "error").mockImplementation(() => { });
        const db = new DuckdbQuackInstance();
        try {
            await db.exec("SELECT 1 AS ok");
            expect(debug).not.toHaveBeenCalled();
            expect(error).not.toHaveBeenCalled();
        } finally {
            debug.mockRestore();
            error.mockRestore();
            await db.close();
        }
    }, 60_000);

    it("logs the server lifecycle when debug is on", async () => {
        const debug = spyOn(console, "debug").mockImplementation(() => { });
        const own = new DuckdbQuackServer({ port: freePort(), token: "own-token", debug: true });
        try {
            await own.start();
            await own.stop();
            const lines = debug.mock.calls.map((call) => call.map(render).join(" "));
            expect(lines.some((line) => line.includes("[quack] starting"))).toBe(true);
            expect(lines.some((line) => line.includes("[quack] serving"))).toBe(true);
            expect(lines.some((line) => line.includes("[quack] stopped"))).toBe(true);
        } finally {
            await own.stop();
            debug.mockRestore();
        }
    }, 120_000);
});

/** `console.debug` arguments as one searchable line. */
function render(part: unknown): string {
    return typeof part === "string" ? part : JSON.stringify(part);
}

// ─── Server lifecycle ─────────────────────────────────────────────────────
//
// What a server must survive: a second `start()`, a restart after `stop()`, and a
// port already served by someone else. Quack binds with SO_REUSEPORT, so none of
// these fail on their own — the wrapper has to make them fail loudly.

describe("server lifecycle", () => {
    it("refuses a port another server already owns", async () => {
        const port = freePort();
        const owner = new DuckdbQuackServer({ port, token: "owner-token" });
        await owner.start();
        try {
            const thief = new DuckdbQuackServer({ port, token: "thief-token" });
            await expect(thief.start()).rejects.toMatchObject({ code: "DUCKDB_QUACK_PORT_IN_USE" });
            await thief.stop();
        } finally {
            await owner.stop();
        }
    }, 120_000);

    it("treats a concurrent start as one attempt, and keeps serving", async () => {
        const server = new DuckdbQuackServer({ port: freePort(), token: "own-token" });
        try {
            const results = await Promise.allSettled([server.start(), server.start()]);
            expect(results.map((result) => result.status)).toEqual(["fulfilled", "fulfilled"]);

            // The database of the running server must still be usable — a second
            // `quack_serve` used to close it, leaving a bound port and a dead engine.
            expect((await server.db.exec("SELECT 1 AS ok")).rows).toEqual([{ ok: 1 }]);
            expect(await server.health()).toBe(true);
        } finally {
            await server.stop();
        }
    }, 120_000);

    it("starts again after stop, on the same file", async () => {
        const directory = await mkdtemp(join(tmpdir(), "quack-restart-"));
        const file = join(directory, "restart.duckdb");
        const port = freePort();

        const first = new DuckdbQuackServer({ port, token: "own-token", dbPath: file });
        await first.start();
        await first.db.createTable("orders", [{ name: "id", type: "string", primaryKey: true }]);
        await first.db.ingest({ table: "orders", rows: [{ id: "a-1" }] });
        await first.db.flush();
        await first.stop();

        const second = new DuckdbQuackServer({ port, token: "own-token", dbPath: file });
        try {
            await second.start();
            const { rows } = await second.db.exec("SELECT count(*) AS n FROM orders");
            expect(Number(rows[0]!.n)).toBe(1);
            expect(await second.health()).toBe(true);
        } finally {
            await second.stop();
            await rm(directory, { recursive: true, force: true });
        }
    }, 180_000);

    it("serves and attaches over IPv6", async () => {
        const port = freePort();
        const server = new DuckdbQuackServer({ port, host: "::1", token: "own-token" });
        try {
            // Unbracketed, `quack:::1:port` reads `:1:port` as the port and the
            // server cannot start at all.
            expect(server.url).toBe(`quack:[::1]:${port}`);
            await server.start();
            const client = new DuckdbQuackInstance({ url: server.url, token: "own-token" });
            try {
                expect((await client.exec("SELECT 1 AS ok")).rows).toEqual([{ ok: 1 }]);
            } finally {
                await client.close();
            }
        } finally {
            await server.stop();
        }
    }, 120_000);

    it("reports itself unhealthy once stopped", async () => {
        const server = new DuckdbQuackServer({ port: freePort(), token: "own-token" });
        await server.start();
        expect(await server.health()).toBe(true);
        await server.stop();
        expect(await server.health()).toBe(false);
    }, 120_000);
});

describe("client reattach", () => {
    it("serializes concurrent re-attaches", async () => {
        const server = new DuckdbQuackServer({ port: freePort(), token: "own-token" });
        await server.start();
        const client = new DuckdbQuackInstance({ url: server.url, token: "own-token" });
        try {
            await client.exec("SELECT 1");
            // A server restart makes every in-flight read call `reattach()` at once;
            // two DETACH/ATTACH on one connection used to fail.
            const results = await Promise.allSettled([client.reattach(), client.reattach(), client.reattach()]);
            expect(results.map((result) => result.status)).toEqual(["fulfilled", "fulfilled", "fulfilled"]);
            expect((await client.exec("SELECT 2 AS ok")).rows).toEqual([{ ok: 2 }]);
        } finally {
            await client.close();
            await server.stop();
        }
    }, 120_000);

    it("releases the native instance when the attach fails", async () => {
        const db = new DuckdbQuackInstance({ url: "quack:127.0.0.1:1", token: "own-token" });
        const error = await db.connect().catch((err) => err);
        expect(error.code).toBe("DUCKDB_QUACK_ATTACH_FAILED");
        // The engine's own `IO Error` names none of the causes: the message adds them.
        expect(String(error.message)).toContain("saturated");
        // A leaked handle would keep the instance open (and, with a dbPath, the file
        // locked) and make the next attempt build a second one on top of it.
        expect(db.isConnected).toBe(false);
        await expect(db.connect()).rejects.toMatchObject({ code: "DUCKDB_QUACK_ATTACH_FAILED" });
        expect(db.isConnected).toBe(false);
    }, 60_000);
});

// ─── Backpressure and shutdown ────────────────────────────────────────────

describe("write queue", () => {
    it("bounds the queued writes instead of growing without limit", async () => {
        const db = new DuckdbQuackInstance({ maxQueuedBatches: 2 });
        try {
            await db.createTable("queue", [
                { name: "id", type: "string", primaryKey: true },
                { name: "n", type: "integer" },
            ]);

            let peak = db.pendingWrites;
            const sampler = setInterval(() => { peak = Math.max(peak, db.pendingWrites); }, 1);
            const rows = (call: number) => Array.from({ length: 200 }, (_, index) => ({ id: `r-${call}-${index}`, n: index }));

            const calls = Array.from({ length: 40 }, (_, call) =>
                db.ingest({ table: "queue", rows: rows(call), insertBatchSize: 200 }));
            await Promise.all(calls);
            await db.flush();
            clearInterval(sampler);

            // The cap holds: producers wait for room rather than piling rows up in JS.
            expect(peak).toBeLessThanOrEqual(2);
            expect(db.pendingWrites).toBe(0);
            const { rows: counted } = await db.exec("SELECT count(*) AS n FROM queue");
            expect(Number(counted[0]!.n)).toBe(8_000);
        } finally {
            await db.close().catch(() => { });
        }
    }, 180_000);

    it("does not let close hang on a stuck write", async () => {
        const db = new DuckdbQuackInstance();
        await db.createTable("slow", [{ name: "id", type: "string" }]);
        // One big batch, closed with a deadline shorter than the write: the
        // connection is interrupted instead of holding the shutdown forever.
        const rows = Array.from({ length: 20_000 }, (_, index) => ({ id: `r-${index}` }));
        await db.ingest({ table: "slow", rows, insertBatchSize: 20_000 });
        await expect(db.close({ timeoutMs: 1 })).rejects.toMatchObject({ code: "DUCKDB_FLUSH_TIMEOUT" });
    }, 120_000);
});

describe("server restart", () => {
    it("restarts in place, and keeps the file", async () => {
        const directory = await mkdtemp(join(tmpdir(), "quack-restart-method-"));
        const file = join(directory, "restart.duckdb");
        const server = new DuckdbQuackServer({ port: freePort(), token: "own-token", dbPath: file });
        try {
            await server.start();
            await server.db.createTable("orders", [{ name: "id", type: "string", primaryKey: true }]);
            await server.db.ingest({ table: "orders", rows: [{ id: "a-1" }] });
            await server.db.flush();

            await server.restart();

            expect(await server.health()).toBe(true);
            const { rows } = await server.db.exec("SELECT count(*) AS n FROM orders");
            expect(Number(rows[0]!.n)).toBe(1);
        } finally {
            await server.stop();
            await rm(directory, { recursive: true, force: true });
        }
    }, 180_000);
});

// ─── Streaming, stats, readiness, pool, appender ──────────────────────────

describe("streaming", () => {
    it("reads a result in batches, local and remote", async () => {
        const db = new DuckdbQuackInstance();
        const server = new DuckdbQuackServer({ port: freePort(), token: "own-token" });
        const client = new DuckdbQuackInstance({ url: server.url, token: "own-token" });
        try {
            await db.createTable("events", [
                { name: "id", type: "string", primaryKey: true },
                { name: "ts", type: "timestamp" },
                { name: "data", type: "json" },
            ]);
            await db.ingest({
                table: "events",
                rows: Array.from({ length: 5_000 }, (_, index) => ({ id: `e-${index}`, data: { index } })),
            });
            await db.flush();
            await server.start();

            for (const [label, source] of [["local", db], ["remote", client]] as const) {
                if (label === "remote") await client.createTable("events", [
                    { name: "id", type: "string", primaryKey: true },
                    { name: "ts", type: "timestamp" },
                    { name: "data", type: "json" },
                ]);
                if (label === "remote") {
                    await client.ingest({
                        table: "events",
                        rows: Array.from({ length: 5_000 }, (_, index) => ({ id: `e-${index}`, data: { index } })),
                    });
                    await client.flush();
                }

                let batches = 0;
                let rows = 0;
                for await (const batch of source.stream("SELECT id FROM events")) {
                    batches += 1;
                    rows += batch.rows.length;
                    expect(batch.columns).toEqual(["id"]);
                }
                expect(rows).toBe(5_000);
                // A chunk is ~2048 rows: a 5000-row result cannot be one batch.
                expect(batches).toBeGreaterThanOrEqual(2);
            }
        } finally {
            await client.close().catch(() => { });
            await server.stop();
            await db.close();
        }
    }, 180_000);

    it("stops on an aborted signal and closes the result", async () => {
        const db = new DuckdbQuackInstance();
        try {
            await db.createTable("rows", [{ name: "id", type: "string" }]);
            await db.ingest({ table: "rows", rows: Array.from({ length: 5_000 }, (_, index) => ({ id: `r-${index}` })) });
            await db.flush();

            const controller = new AbortController();
            let seen = 0;
            await expect((async () => {
                for await (const batch of db.stream("SELECT id FROM rows", { signal: controller.signal })) {
                    seen += batch.rows.length;
                    controller.abort();
                }
            })()).rejects.toMatchObject({ code: "DUCKDB_STREAM_ABORTED" });
            expect(seen).toBeGreaterThan(0);
            expect(seen).toBeLessThan(5_000);
        } finally {
            await db.close();
        }
    }, 120_000);

    it("binds values locally and inlines them on an attached instance", async () => {
        const db = new DuckdbQuackInstance();
        const server = new DuckdbQuackServer({ port: freePort(), token: "own-token" });
        const client = new DuckdbQuackInstance({ url: server.url, token: "own-token" });
        const columns = [
            { name: "id", type: "string", primaryKey: true },
            { name: "ts", type: "timestamp" },
            { name: "data", type: "json" },
        ];
        try {
            await db.createTable("events", columns);
            await db.ingest({
                table: "events",
                rows: [{ id: "a-1", data: { ref: "A" } }, { id: "b-2", data: { ref: "B" } }],
            });
            await db.flush();
            await server.start();
            await client.createTable("events", columns);
            await client.ingest({
                table: "events",
                rows: [{ id: "a-1", data: { ref: "A" } }, { id: "b-2", data: { ref: "B" } }],
            });
            await client.flush();

            for (const [label, source] of [["local", db], ["remote", client]] as const) {
                void label;
                const ids: string[] = [];
                for await (const batch of source.stream("SELECT id FROM events WHERE id = $1", { values: ["a-1"] })) {
                    for (const row of batch.rows) ids.push(row.id as string);
                }
                expect(ids).toEqual(["a-1"]);

                // The value is a literal, never SQL: a quote in it stays data.
                let injected = 0;
                for await (const batch of source.stream("SELECT id FROM events WHERE id = $1", { values: ["a' OR '1'='1"] })) {
                    injected += batch.rows.length;
                }
                expect(injected).toBe(0);
            }
        } finally {
            await client.close().catch(() => { });
            await server.stop();
            await db.close();
        }
    }, 180_000);

    it("wraps a bad statement in a DuckdbQuackError and counts the error", async () => {
        const db = new DuckdbQuackInstance();
        try {
            await db.connect();
            const before = db.stats.errors;
            await expect((async () => {
                for await (const batch of db.stream("SELECT * FROM no_such_table")) void batch;
            })()).rejects.toMatchObject({ code: "DUCKDB_ERROR" });
            expect(db.stats.errors).toBe(before + 1);
        } finally {
            await db.close();
        }
    }, 120_000);

    it("re-attaches and retries a stream after the server restarts", async () => {
        const directory = await mkdtemp(join(tmpdir(), "quack-stream-reattach-"));
        const file = join(directory, "stream.duckdb");
        const port = freePort();
        const token = "stream-token";

        const first = new DuckdbQuackServer({ port, token, dbPath: file });
        await first.start();
        const db = new DuckdbQuackInstance({ url: first.url, token });
        try {
            await db.exec("CREATE TABLE t AS SELECT 21 AS n");
            await first.stop();

            const second = new DuckdbQuackServer({ port, token, dbPath: file });
            await second.start();
            try {
                // No try/catch, no manual reattach: a stream retries the open once,
                // like `exec` does for a read.
                const rows: unknown[] = [];
                for await (const batch of db.stream("SELECT n FROM t")) rows.push(...batch.rows);
                expect(rows).toEqual([{ n: 21 }]);
                expect(db.stats.retries).toBe(1);
            } finally {
                await second.stop();
            }
        } finally {
            await db.close().catch(() => { });
            await rm(directory, { recursive: true, force: true });
        }
    }, 120_000);
});

describe("stats and readiness", () => {
    it("counts queries, rows and writes", async () => {
        const db = new DuckdbQuackInstance();
        try {
            await db.createTable("counted", [{ name: "id", type: "string", primaryKey: true }]);
            await db.ingest({ table: "counted", rows: [{ id: "a" }, { id: "b" }, { id: "c" }] });
            await db.flush();
            const { rows } = await db.exec("SELECT count(*) AS n FROM counted");

            const stats = db.stats;
            expect(Number(rows[0]!.n)).toBe(3);
            expect(stats.written).toBe(3);
            expect(stats.queries).toBeGreaterThanOrEqual(1);
            expect(stats.rows).toBeGreaterThanOrEqual(1);
            expect(stats.errors).toBe(0);
            expect(stats.pendingWrites).toBe(0);
            expect(stats.connected).toBe(true);
            expect(stats.uptimeMs).toBeGreaterThan(0);
        } finally {
            await db.close();
        }
    }, 120_000);

    it("serves a readiness endpoint that follows the listener", async () => {
        const port = freePort();
        const server = new DuckdbQuackServer({ port, token: "own-token", healthPort: freePort() });
        try {
            await server.start();
            const url = `http://127.0.0.1:${server.healthPort}/`;
            const response = await fetch(url);
            expect(response.status).toBe(200);
            expect(await response.json()).toMatchObject({ ok: true, listenUri: server.listenUri });

            const stats = await server.stats();
            expect(stats).toMatchObject({ running: true, healthy: true, connections: 0 });

            await server.stop();
            await expect(fetch(url)).rejects.toThrow();
        } finally {
            await server.stop();
        }
    }, 120_000);
});

describe("client pool", () => {
    it("never exceeds its size, and refuses once closed", async () => {
        const server = new DuckdbQuackServer({ port: freePort(), token: "own-token" });
        await server.start();
        const pool = new DuckdbQuackPool({ url: server.url, token: "own-token", size: 2 });
        try {
            const results = await Promise.all(
                Array.from({ length: 8 }, (_, index) => pool.exec(`SELECT ${index} AS n`)),
            );
            expect(results.map((result) => Number(result.rows[0]!.n)).sort((a, b) => a - b))
                .toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
            expect(pool.created).toBeLessThanOrEqual(2);
            expect(pool.idle).toBe(2);

            await pool.close();
            await expect(pool.exec("SELECT 1")).rejects.toMatchObject({ code: "DUCKDB_CLOSED" });
        } finally {
            await pool.close();
            await server.stop();
        }
    }, 180_000);

    it("never hands out a client the callback closed", async () => {
        const server = new DuckdbQuackServer({ port: freePort(), token: "own-token" });
        await server.start();
        const pool = new DuckdbQuackPool({ url: server.url, token: "own-token", size: 1 });
        try {
            // Closing a borrowed client is a caller mistake — the pool must notice
            // and replace it instead of returning a dead handle to the next call.
            await pool.withClient(async (db) => {
                await db.exec("SELECT 1");
                await db.close();
            });
            expect(pool.created).toBe(0);
            expect((await pool.exec("SELECT 2 AS ok")).rows).toEqual([{ ok: 2 }]);
            expect(pool.created).toBe(1);
        } finally {
            await pool.close();
            await server.stop();
        }
    }, 180_000);
});

describe("appender ingest", () => {
    it("writes typed rows locally, and refuses the remote", async () => {
        const db = new DuckdbQuackInstance();
        const server = new DuckdbQuackServer({ port: freePort(), token: "own-token" });
        const client = new DuckdbQuackInstance({ url: server.url, token: "own-token" });
        try {
            await db.createTable("appended", [
                { name: "id", type: "string", primaryKey: true },
                { name: "ts", type: "timestamp" },
                { name: "data", type: "json" },
            ]);
            await db.ingest({
                table: "appended",
                appender: true,
                rows: [{ id: "a-1", ts: "2026-10-01 08:30:00", data: { ref: "A-1" } }],
            });
            await db.flush();
            const { rows } = await db.exec("SELECT id, ts, data FROM appended");
            expect(rows).toEqual([{ id: "a-1", ts: "2026-10-01 08:30:00", data: '{"ref":"A-1"}' }]);

            await server.start();
            await expect(client.ingest({ table: "appended", rows: [{ id: "b" }], appender: true }))
                .rejects.toMatchObject({ code: "DUCKDB_APPENDER_REMOTE" });
        } finally {
            await client.close().catch(() => { });
            await server.stop();
            await db.close();
        }
    }, 180_000);
});
