import { describe, it, expect } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DuckdbQuackError, DuckdbQuackPool, DuckdbQuackServer } from "../index";
import { freePort, sleep } from "./helpers";

/**
 * `DuckdbQuackPool`, tested against a real Quack server.
 *
 * The constructor guards are the point: a pool without a `url` has nothing to share,
 * so it would open one independent local database per client instead of refusing —
 * and the queue limits are what keep a saturated pool from parking callers forever.
 */

const TOKEN = "pool-secret";

/** The error a throwing call raised — keeps the code in the assertion. */
function captureThrow(run: () => unknown): any {
    try {
        run();
    } catch (err) {
        return err;
    }
    throw new Error("expected the call to throw");
}

describe("pool configuration", () => {
    it("refuses a pool with no remote url", () => {
        for (const options of [{}, { dbPath: "./x.duckdb" }]) {
            const error = captureThrow(() => new DuckdbQuackPool(options));
            expect(error).toBeInstanceOf(DuckdbQuackError);
            expect(error.code).toBe("DUCKDB_POOL_REMOTE_REQUIRED");
        }
    });

    it("validates size and the queue limits", () => {
        const url = "quack:127.0.0.1:1";
        for (const size of [0, -1, 1.5]) {
            expect(captureThrow(() => new DuckdbQuackPool({ url, size })).code).toBe("DUCKDB_POOL_SIZE_INVALID");
        }
        for (const options of [
            { maxQueue: -1 },
            { maxQueue: 1.5 },
            { acquireTimeoutMs: -1 },
            { acquireTimeoutMs: Number.POSITIVE_INFINITY },
            { idleTimeoutMs: -1 },
            { idleTimeoutMs: Number.NaN },
        ]) {
            expect(captureThrow(() => new DuckdbQuackPool({ url, ...options })).code).toBe("DUCKDB_POOL_OPTION_INVALID");
        }
    });

    it("keeps its defaults bounded", () => {
        const pool = new DuckdbQuackPool({ url: "quack:127.0.0.1:1" });
        expect(pool.size).toBe(4);
        expect(pool.maxQueue).toBe(Number.POSITIVE_INFINITY);
        expect(pool.acquireTimeoutMs).toBe(30_000);
        expect(pool.idleTimeoutMs).toBe(60_000);
    });
});

describe("pool over a real server", () => {
    it("runs a statement through a client attached to the server", async () => {
        const server = new DuckdbQuackServer({ port: freePort(), token: TOKEN });
        await server.start();
        const pool = new DuckdbQuackPool({ url: server.url, token: TOKEN, size: 1 });
        try {
            const { rows } = await pool.exec("SELECT 42 AS n");
            expect(rows).toEqual([{ n: 42 }]);
            expect(pool.created).toBe(1);
            expect(pool.idle).toBe(1);
        } finally {
            await pool.close();
            await server.stop();
        }
    }, 180_000);

    it("never exceeds its size under concurrency", async () => {
        const server = new DuckdbQuackServer({ port: freePort(), token: TOKEN });
        await server.start();
        const pool = new DuckdbQuackPool({ url: server.url, token: TOKEN, size: 2 });
        try {
            const results = await Promise.all(
                Array.from({ length: 6 }, (_, index) =>
                    pool.withClient(async (db) => {
                        await sleep(40);
                        return db.exec(`SELECT ${index} AS n`);
                    }),
                ),
            );
            expect(results.map((result) => Number(result.rows[0]!.n))).toEqual([0, 1, 2, 3, 4, 5]);
            expect(pool.created).toBe(2);
            expect(pool.waiting).toBe(0);
        } finally {
            await pool.close();
            await server.stop();
        }
    }, 180_000);

    it("refuses a caller past maxQueue instead of queueing it", async () => {
        const server = new DuckdbQuackServer({ port: freePort(), token: TOKEN });
        await server.start();
        const pool = new DuckdbQuackPool({ url: server.url, token: TOKEN, size: 1, maxQueue: 0 });
        try {
            let release!: () => void;
            const held = new Promise<void>((resolve) => { release = resolve; });
            const busy = pool.withClient(async () => { await held; });
            await sleep(80);

            await expect(pool.exec("SELECT 1")).rejects.toMatchObject({ code: "DUCKDB_POOL_QUEUE_FULL" });
            expect(pool.waiting).toBe(0);

            release();
            await busy;
            expect((await pool.exec("SELECT 7 AS n")).rows).toEqual([{ n: 7 }]);
        } finally {
            await pool.close();
            await server.stop();
        }
    }, 180_000);

    it("times a waiting caller out — pool default, and per call", async () => {
        const server = new DuckdbQuackServer({ port: freePort(), token: TOKEN });
        await server.start();
        const pool = new DuckdbQuackPool({ url: server.url, token: TOKEN, size: 1, acquireTimeoutMs: 120 });
        try {
            let release!: () => void;
            const held = new Promise<void>((resolve) => { release = resolve; });
            const busy = pool.withClient(async () => { await held; });
            await sleep(80);

            // The pool default (120 ms) applies.
            await expect(pool.exec("SELECT 1")).rejects.toMatchObject({ code: "DUCKDB_POOL_TIMEOUT" });
            // A borrow may ask for its own bound.
            await expect(pool.withClient(async () => { }, { timeoutMs: 20 }))
                .rejects.toMatchObject({ code: "DUCKDB_POOL_TIMEOUT" });
            // A timed-out caller left the queue — it is not counted, and it did not
            // consume the client that becomes free next.
            expect(pool.waiting).toBe(0);

            release();
            await busy;
            expect((await pool.exec("SELECT 7 AS n")).rows).toEqual([{ n: 7 }]);
        } finally {
            await pool.close();
            await server.stop();
        }
    }, 180_000);

    it("closes idle clients after idleTimeoutMs, releasing their session", async () => {
        const server = new DuckdbQuackServer({ port: freePort(), token: TOKEN });
        await server.start();
        const pool = new DuckdbQuackPool({ url: server.url, token: TOKEN, size: 1, idleTimeoutMs: 120 });
        try {
            await pool.exec("SELECT 1");
            expect(pool.created).toBe(1);
            expect(pool.idle).toBe(1);

            await sleep(400);
            expect(pool.idle).toBe(0);
            expect(pool.created).toBe(0);

            // A new call simply builds a fresh client.
            expect((await pool.exec("SELECT 5 AS n")).rows).toEqual([{ n: 5 }]);
            expect(pool.created).toBe(1);
        } finally {
            await pool.close();
            await server.stop();
        }
    }, 180_000);

    it("rejects the callers still waiting when the pool closes", async () => {
        const server = new DuckdbQuackServer({ port: freePort(), token: TOKEN });
        await server.start();
        const pool = new DuckdbQuackPool({ url: server.url, token: TOKEN, size: 1 });
        try {
            let release!: () => void;
            const held = new Promise<void>((resolve) => { release = resolve; });
            const busy = pool.withClient(async () => { await held; });
            await sleep(80);

            const waiting = pool.exec("SELECT 1");
            await sleep(40);
            expect(pool.waiting).toBe(1);

            await pool.close();
            await expect(waiting).rejects.toMatchObject({ code: "DUCKDB_CLOSED" });
            expect(pool.waiting).toBe(0);

            release();
            await busy.catch(() => { });
        } finally {
            await pool.close();
            await server.stop();
        }
    }, 180_000);

    it("drops a client whose transport died under an ordinary error", async () => {
        const server = new DuckdbQuackServer({ port: freePort(), token: TOKEN });
        await server.start();
        const pool = new DuckdbQuackPool({ url: server.url, token: TOKEN, size: 1 });
        try {
            await pool.exec("SELECT 1");

            // `isConnected` still says true (the handle is there) but the session is
            // gone: the pool must probe and drop it, not hand it to the next caller.
            let failure: any;
            try {
                await pool.withClient(async (db) => {
                    const { connection } = await db.raw();
                    connection.closeSync();
                    throw new Error("boom");
                });
            } catch (err) {
                failure = err;
            }
            expect(String(failure?.message)).toBe("boom");
            expect(pool.created).toBe(0);

            expect((await pool.exec("SELECT 3 AS n")).rows).toEqual([{ n: 3 }]);
            expect(pool.created).toBe(1);
        } finally {
            await pool.close();
            await server.stop();
        }
    }, 180_000);

    it("keeps a healthy client after an ordinary error, and re-attaches one after a restart", async () => {
        const directory = await mkdtemp(join(tmpdir(), "quack-pool-reattach-"));
        const file = join(directory, "pool.duckdb");
        const port = freePort();
        const token = "pool-restart";

        const first = new DuckdbQuackServer({ port, token, dbPath: file });
        await first.start();
        // `autoReattach: false` so the failure reaches the pool instead of being
        // retried inside `exec()` — this is the pool's own recovery path.
        const pool = new DuckdbQuackPool({ url: first.url, token, size: 1, autoReattach: false });
        try {
            await pool.exec("CREATE TABLE t AS SELECT 9 AS n");

            // An ordinary error (bad SQL) leaves a healthy client in the pool.
            await expect(pool.exec("SELECT * FROM does_not_exist")).rejects.toMatchObject({ code: "DUCKDB_ERROR" });
            expect(pool.created).toBe(1);
            expect((await pool.exec("SELECT n FROM t")).rows).toEqual([{ n: 9 }]);

            await first.stop();
            const second = new DuckdbQuackServer({ port, token, dbPath: file });
            await second.start();
            try {
                // The call fails (the pool never retries it)…
                await expect(pool.exec("SELECT n FROM t")).rejects.toMatchObject({
                    code: "DUCKDB_QUACK_DATABASE_INVALIDATED",
                });
                // …but the client went back re-attached: the next call just works.
                expect((await pool.exec("SELECT n FROM t")).rows).toEqual([{ n: 9 }]);
                expect(pool.created).toBe(1);
            } finally {
                await second.stop();
            }
        } finally {
            await pool.close();
            await first.stop().catch(() => { });
            await rm(directory, { recursive: true, force: true });
        }
    }, 180_000);
});
