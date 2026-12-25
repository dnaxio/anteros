/**
 * The **shared Quack client pool** — one bounded pool per endpoint (`url` + token).
 *
 * The audit mirror and the DuckDB agent memory used to open a `DuckdbQuackInstance`
 * of their own: one Quack session per tenant per feature, and the server refuses new
 * clients past `quack_server_max_connections` (1024) with an error that looks like a
 * network failure. Through this registry both features borrow from the same pool, so
 * the session count follows the pool `size`, no longer the tenant count.
 *
 * A local `dbPath` is not pooled: it is a database file of its own, not a session on
 * a shared server — those callers keep their dedicated instance.
 *
 * A pool lives for the process; its idle clients are closed by the pool itself
 * (`idleTimeoutMs`). `closeQuackPools()` is the teardown hook (shutdown, tests).
 */

type Pool = any;

/** A pool under construction — the same promise is shared by concurrent callers. */
const pools = new Map<string, Promise<Pool>>();

/** `quack://host:port` and `quack:host:port` are the same endpoint. */
function normaliseUrl(url: string): string {
    const trimmed = String(url ?? "").trim();
    return /^quack:\/\//i.test(trimmed) ? `quack:${trimmed.slice("quack://".length)}` : trimmed;
}

/** The pool of a Quack endpoint, created on first use. */
export async function quackPool(url: string, token?: string): Promise<Pool> {
    const endpoint = normaliseUrl(url);
    if (!/^quack:/i.test(endpoint)) {
        throw new Error(`quackPool needs a quack: endpoint, got '${url}'`);
    }
    const key = `${endpoint}\u0000${token ?? ""}`;

    let pending = pools.get(key);
    if (!pending) {
        pending = (async () => {
            const { DuckdbQuackPool } = await import("@anteros/duckdb");
            return new DuckdbQuackPool({ url: endpoint, ...(token ? { token } : {}) });
        })();
        pools.set(key, pending);
        // A pool that could not be built must not be cached for the life of the process.
        pending.catch(() => {
            if (pools.get(key) === pending) pools.delete(key);
        });
    }
    return pending;
}

/** Borrow one client of the endpoint's pool for the duration of `work`. */
export async function withQuackClient<T>(
    url: string,
    token: string | undefined,
    work: (db: any) => Promise<T>,
): Promise<T> {
    const pool = await quackPool(url, token);
    return pool.withClient(work);
}

/** Close every shared pool (graceful shutdown, tests). A later call opens a fresh pool. */
export async function closeQuackPools(): Promise<void> {
    const pending = [...pools.values()];
    pools.clear();
    for (const entry of pending) {
        try {
            const pool = await entry;
            await pool.close();
        } catch { /* already gone */ }
    }
}
