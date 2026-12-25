import { DuckdbQuackInstance, DuckdbQuackError } from "./quack";
import type { DuckdbExecResult, QuackInstanceOptions } from "../types/quack";

/** What a pool is configured with — the instance's options, plus its size and limits. */
export type DuckdbQuackPoolOptions = QuackInstanceOptions & {
    /** Clients kept at most (default `4`). */
    size?: number;
    /**
     * Callers allowed to wait for a client (default: unbounded). Past it, a caller
     * is refused at once with `DUCKDB_POOL_QUEUE_FULL` instead of queueing behind
     * everyone else.
     */
    maxQueue?: number;
    /**
     * How long a caller may wait for a client (ms). Default `30_000`; `0` waits
     * forever. Past it the caller gets `DUCKDB_POOL_TIMEOUT` and leaves the queue.
     */
    acquireTimeoutMs?: number;
    /**
     * Close a client that stayed idle this long (ms). Default `60_000`; `0` keeps
     * idle clients open. An idle client holds a Quack session — the server refuses
     * new clients past `quack_server_max_connections` (1024) — so a pool that
     * outlives its burst must give its sessions back.
     */
    idleTimeoutMs?: number;
};

/** Per-borrow options of `withClient()`. */
export type DuckdbQuackPoolBorrowOptions = {
    /** How long this caller may wait for a client (ms) — overrides `acquireTimeoutMs`. */
    timeoutMs?: number;
};

/**
 * A **bounded pool of Quack clients** — one session per client, reused instead of
 * re-created per request.
 *
 * ```ts
 * const pool = new DuckdbQuackPool({ url, token, size: 4 });
 *
 * const { rows } = await pool.exec("SELECT count(*) AS n FROM tickets");
 *
 * await pool.withClient(async (db) => {
 *   await db.ingest({ table: "events", rows });
 *   await db.flush();
 * });
 *
 * await pool.close();
 * ```
 *
 * Why: one `DuckdbQuackInstance` is one Quack session, and the server refuses new
 * clients past `quack_server_max_connections` (default `1024`) — with an error that
 * looks like a network failure. A pool makes "one client per request" impossible to
 * get wrong: `withClient()` always returns its client, even when the callback throws.
 *
 * A client whose attachment was invalidated (the server restarted) is **re-attached**
 * before it goes back to the pool; one that is closed, broken or cannot re-attach is
 * dropped and replaced on the next call.
 *
 * Waiting is bounded: `acquireTimeoutMs` (default 30 s, `0` = forever) and `maxQueue`
 * cap the queue instead of parking callers indefinitely, and `idleTimeoutMs` (default
 * 60 s, `0` = never) closes clients nobody borrowed, releasing their sessions.
 *
 * A pool is **remote only**: without a `url`, its clients would open N independent
 * local databases instead of sharing the one behind the server, so the constructor
 * refuses that configuration.
 */
export class DuckdbQuackPool {
    /** The maximum number of clients (`size`). */
    readonly size: number;
    /** Callers allowed to wait for a client (default: unbounded). */
    readonly maxQueue: number;
    /** How long a caller may wait for a client, in ms (`0` = forever). */
    readonly acquireTimeoutMs: number;
    /** How long an idle client is kept, in ms (`0` = forever). */
    readonly idleTimeoutMs: number;

    #options: QuackInstanceOptions;
    #idle: DuckdbQuackInstance[] = [];
    #idleTimers = new Map<DuckdbQuackInstance, ReturnType<typeof setTimeout>>();
    #live = new Set<DuckdbQuackInstance>();
    #waiters: Array<{
        resolve: (db: DuckdbQuackInstance) => void;
        reject: (error: unknown) => void;
        timer?: ReturnType<typeof setTimeout>;
    }> = [];
    #closed = false;

    constructor(options: DuckdbQuackPoolOptions = {}) {
        const { size = 4, maxQueue = Number.POSITIVE_INFINITY, acquireTimeoutMs = 30_000, idleTimeoutMs = 60_000, ...rest } = options;
        if (!Number.isInteger(size) || size < 1) {
            throw new DuckdbQuackError("A pool needs a `size` of at least 1", "DUCKDB_POOL_SIZE_INVALID");
        }
        if (!String(rest.url ?? "").trim()) {
            throw new DuckdbQuackError(
                "A pool needs a `url` — without one, each client would open its own local database",
                "DUCKDB_POOL_REMOTE_REQUIRED",
            );
        }
        if (!(maxQueue === Number.POSITIVE_INFINITY || (Number.isInteger(maxQueue) && maxQueue >= 0))) {
            throw new DuckdbQuackError("`maxQueue` must be a whole number of callers, at least 0", "DUCKDB_POOL_OPTION_INVALID");
        }
        if (!Number.isFinite(acquireTimeoutMs) || acquireTimeoutMs < 0) {
            throw new DuckdbQuackError("`acquireTimeoutMs` must be a number of milliseconds, at least 0", "DUCKDB_POOL_OPTION_INVALID");
        }
        if (!Number.isFinite(idleTimeoutMs) || idleTimeoutMs < 0) {
            throw new DuckdbQuackError("`idleTimeoutMs` must be a number of milliseconds, at least 0", "DUCKDB_POOL_OPTION_INVALID");
        }
        this.size = size;
        this.maxQueue = maxQueue;
        this.acquireTimeoutMs = acquireTimeoutMs;
        this.idleTimeoutMs = idleTimeoutMs;
        this.#options = rest;
    }

    /** Clients currently opened (borrowed + idle). */
    get created(): number {
        return this.#live.size;
    }

    /** Clients waiting to be borrowed. */
    get idle(): number {
        return this.#idle.length;
    }

    /** Callers waiting for a client. */
    get waiting(): number {
        return this.#waiters.length;
    }

    get isClosed(): boolean {
        return this.#closed;
    }

    /**
     * Borrow a client for the duration of `work`, then give it back — the callback
     * throwing does not leak it.
     *
     * When every client is busy the caller waits, bounded by `timeoutMs` (this call)
     * or the pool's `acquireTimeoutMs`: past it, `DUCKDB_POOL_TIMEOUT`.
     */
    async withClient<T>(
        work: (db: DuckdbQuackInstance) => Promise<T>,
        options: DuckdbQuackPoolBorrowOptions = {},
    ): Promise<T> {
        const db = await this.#acquire(options.timeoutMs ?? this.acquireTimeoutMs);
        let reusable = true;
        try {
            return await work(db);
        } catch (err: any) {
            reusable = await this.#recover(db, err);
            throw err;
        } finally {
            this.#release(db, reusable);
        }
    }

    /** Borrow one client for a single statement. */
    exec(sql: string, values?: any[] | Record<string, any>): Promise<DuckdbExecResult> {
        return this.withClient((db) => db.exec(sql, values));
    }

    /** Close every client and refuse the next call. Idempotent. */
    async close(): Promise<void> {
        if (this.#closed) return;
        this.#closed = true;
        const error = new DuckdbQuackError("This pool is closed", "DUCKDB_CLOSED");
        for (const waiter of this.#waiters.splice(0)) {
            if (waiter.timer) clearTimeout(waiter.timer);
            waiter.reject(error);
        }
        for (const timer of this.#idleTimers.values()) clearTimeout(timer);
        this.#idleTimers.clear();

        const clients = [...this.#live];
        this.#live.clear();
        this.#idle.length = 0;
        await Promise.all(clients.map((db) => db.close().catch(() => { })));
    }

    async #acquire(timeoutMs: number): Promise<DuckdbQuackInstance> {
        if (this.#closed) throw new DuckdbQuackError("This pool is closed", "DUCKDB_CLOSED");

        const idle = this.#idle.pop();
        if (idle) {
            this.#clearIdleTimer(idle);
            return idle;
        }

        if (this.#live.size < this.size) {
            const db = new DuckdbQuackInstance(this.#options);
            this.#live.add(db);
            try {
                await db.connect();
            } catch (err) {
                this.#live.delete(db);
                throw err;
            }
            return db;
        }

        if (this.#waiters.length >= this.maxQueue) {
            throw new DuckdbQuackError(
                `The pool is saturated — ${this.size} client(s) busy and ${this.#waiters.length} caller(s) already waiting`,
                "DUCKDB_POOL_QUEUE_FULL",
            );
        }

        return new Promise<DuckdbQuackInstance>((resolve, reject) => {
            const waiter: { resolve: (db: DuckdbQuackInstance) => void; reject: (error: unknown) => void; timer?: ReturnType<typeof setTimeout> } = { resolve, reject };
            if (timeoutMs > 0) {
                waiter.timer = setTimeout(() => {
                    const at = this.#waiters.indexOf(waiter);
                    if (at >= 0) this.#waiters.splice(at, 1);
                    reject(new DuckdbQuackError(
                        `No client was free within ${timeoutMs} ms — the pool is saturated`,
                        "DUCKDB_POOL_TIMEOUT",
                    ));
                }, timeoutMs);
                // Waiting for a client must not be the reason the process stays up.
                waiter.timer.unref?.();
            }
            this.#waiters.push(waiter);
        });
    }

    /** Pop the next waiter (its timeout timer cleared) — `undefined` when nobody waits. */
    #nextWaiter(): { resolve: (db: DuckdbQuackInstance) => void; reject: (error: unknown) => void } | undefined {
        const waiter = this.#waiters.shift();
        if (waiter?.timer) clearTimeout(waiter.timer);
        return waiter;
    }

    #release(db: DuckdbQuackInstance, reusable: boolean): void {
        if (!this.#live.has(db)) return;
        // A callback may have closed the client itself (`await db.close()` inside
        // `withClient`) — never hand a dead handle to the next caller.
        if (!reusable || this.#closed || !db.isConnected) {
            this.#live.delete(db);
            this.#clearIdleTimer(db);
            void db.close().catch(() => { });
            // A waiter must not stay parked forever because that slot just died:
            // the pool is below `size` again, so build a replacement for it.
            const waiter = this.#nextWaiter();
            if (waiter) this.#acquire(0).then(waiter.resolve, waiter.reject);
            return;
        }
        const waiter = this.#nextWaiter();
        if (waiter) waiter.resolve(db);
        else {
            this.#idle.push(db);
            this.#armIdleTimer(db);
        }
    }

    /** Close one idle client once its idle window is over. */
    #armIdleTimer(db: DuckdbQuackInstance): void {
        if (this.idleTimeoutMs <= 0) return;
        this.#clearIdleTimer(db);
        const timer = setTimeout(() => { void this.#expireIdle(db); }, this.idleTimeoutMs);
        timer.unref?.();
        this.#idleTimers.set(db, timer);
    }

    #clearIdleTimer(db: DuckdbQuackInstance): void {
        const timer = this.#idleTimers.get(db);
        if (timer) clearTimeout(timer);
        this.#idleTimers.delete(db);
    }

    async #expireIdle(db: DuckdbQuackInstance): Promise<void> {
        this.#idleTimers.delete(db);
        // Borrowed meanwhile (or closed with the pool): nothing to retire.
        const at = this.#idle.indexOf(db);
        if (this.#closed || at < 0 || !this.#live.has(db)) return;
        this.#idle.splice(at, 1);
        this.#live.delete(db);
        await db.close().catch(() => { });
    }

    /**
     * Make a client usable again after `work` threw. Returns whether it may go back
     * to the pool: a restarted server is re-attached, anything else that killed the
     * client (closed handle, broken attach, dead transport) drops it.
     */
    async #recover(db: DuckdbQuackInstance, err: any): Promise<boolean> {
        const code = String(err?.code ?? "");
        if (code === "DUCKDB_QUACK_DATABASE_INVALIDATED") {
            try {
                await db.reattach();
                return true;
            } catch {
                await db.close().catch(() => { });
                return false;
            }
        }
        if (code === "DUCKDB_CLOSED" || !db.isConnected) {
            await db.close().catch(() => { });
            return false;
        }
        // `isConnected` only says the handle is still there: a session killed at the
        // transport level keeps it `true` and would poison the next caller. Probe it.
        try {
            const { connection } = await db.raw();
            await connection.run("SELECT 1");
            return true;
        } catch {
            await db.close().catch(() => { });
            return false;
        }
    }
}
