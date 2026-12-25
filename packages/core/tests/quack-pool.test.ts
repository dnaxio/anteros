import { describe, it, expect, afterEach } from "bun:test";
import { DuckdbQuackServer } from "@anteros/duckdb";
import { DuckdbAgentMemory } from "../lib/agentMemory";
import { quackPool, closeQuackPools } from "../lib/quackPool";
import type { AgentMessage } from "../types/agent";

/**
 * The **shared Quack pool** — `quackPool.ts`.
 *
 * The audit mirror and the DuckDB agent memory each used to open a
 * `DuckdbQuackInstance` of their own: one Quack session per store, and the server
 * refuses new clients past `quack_server_max_connections`. Here both features
 * borrow from one pool per endpoint, so the sessions no longer follow the store count.
 */

const message = (role: string, content: string): AgentMessage => ({ role, content } as AgentMessage);

async function freePort(): Promise<number> {
    const probe = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() { /* nothing */ } } });
    const port = probe.port;
    probe.stop(true);
    return port;
}

afterEach(async () => {
    await closeQuackPools();
});

describe("shared Quack pool", () => {
    it("is one pool per endpoint, however the url is written", async () => {
        const first = await quackPool("quack:127.0.0.1:9495", "a-token");
        const same = await quackPool("quack://127.0.0.1:9495", "a-token");
        const otherToken = await quackPool("quack:127.0.0.1:9495", "b-token");
        const otherHost = await quackPool("quack:127.0.0.1:9496", "a-token");

        expect(same).toBe(first);
        expect(otherToken).not.toBe(first);
        expect(otherHost).not.toBe(first);
        expect(first.size).toBe(4);
    });

    it("shares one session between every store pointed at the same server", async () => {
        const token = "shared-pool-token";
        const server = new DuckdbQuackServer({ token, port: await freePort(), disableSsl: true });
        await server.start();

        const stores = [
            new DuckdbAgentMemory({ table: "pool_threads_a", url: server.listenUri, token } as any),
            new DuckdbAgentMemory({ table: "pool_threads_b", url: server.listenUri.replace("quack:", "quack://"), token } as any),
            new DuckdbAgentMemory({ table: "pool_threads_c", url: server.listenUri, token } as any),
        ];

        try {
            for (const [index, store] of stores.entries()) {
                await store.save(`t-${index}`, [message("user", `hello ${index}`)], { resourceId: "R" });
                expect((await store.get(`t-${index}`, { resourceId: "R" })).map((m) => m.content)).toEqual([`hello ${index}`]);
            }

            // Three stores, one server: one pooled session — not three.
            const pool = await quackPool(server.listenUri, token);
            expect(pool.created).toBeLessThanOrEqual(pool.size);
            expect(pool.created).toBe(1);
            expect((await server.stats()).connections).toBe(1);

            // Every store's rows really are on the server, side by side.
            expect(Number((await server.db.exec(`SELECT count(*)::INT AS n FROM "pool_threads_a"`)).rows[0]!.n)).toBe(1);
            expect(Number((await server.db.exec(`SELECT count(*)::INT AS n FROM "pool_threads_c"`)).rows[0]!.n)).toBe(1);
        } finally {
            for (const store of stores) await store.close();
            await closeQuackPools();
            await server.stop();
        }
    }, 30_000);

    it("refuses an endpoint that is not quack:", async () => {
        await expect(quackPool("http://127.0.0.1:9494")).rejects.toThrow(/quack:/);
    });
});
