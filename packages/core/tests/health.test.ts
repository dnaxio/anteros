import { describe, it, expect, afterEach } from "bun:test";
import { createApp } from "../server/hono";
import { formatConfig } from "../server/config";

/**
 * #54 — `/health` is a **liveness flag**; the detailed metrics are a dedicated,
 * token-protected route, mounted only when a token is configured.
 *
 * A real `Bun.serve` (not `app.request`) so `getConnInfo`/`ipRestriction` see an
 * address — the same path a deployment takes.
 */

const TOKEN = "metrics-test-token";
const open: any[] = [];

function serve(metrics?: { token?: string } | undefined) {
    formatConfig({
        server: { port: 4000, jwt: { secret: "health-test-secret-0123456789abcdef" }, metrics },
        tenants: [],
    } as any);
    const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: createApp().fetch });
    open.push(server);
    return server;
}

const url = (server: any, path: string) => new URL(path, server.url).href;

afterEach(() => {
    for (const server of open.splice(0)) {
        try { server.stop(true); } catch { /* already stopped */ }
    }
    delete process.env.ANTEROS_METRICS_TOKEN;
});

describe("GET /health — liveness only", () => {
    it("returns `{ ok: true }`, and nothing else", async () => {
        const server = serve();
        const res = await fetch(url(server, "/health"));
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ ok: true });
    });
});

describe("GET /metrics — token protected", () => {
    it("is not mounted without a configured token", async () => {
        const server = serve(undefined);
        expect((await fetch(url(server, "/metrics"))).status).toBe(404);
    });

    it("refuses a request without a token, or with a wrong one", async () => {
        const server = serve({ token: TOKEN });

        const missing = await fetch(url(server, "/metrics"));
        expect(missing.status).toBe(401);
        expect(missing.headers.get("www-authenticate")).toBe("Bearer, Metrics");
        expect(await missing.json()).toMatchObject({ code: "METRICS_UNAUTHORIZED" });

        const wrong = await fetch(url(server, "/metrics"), { headers: { "x-metrics-token": "nope" } });
        expect(wrong.status).toBe(401);
    });

    it("serves the full metrics with `x-metrics-token`", async () => {
        const server = serve({ token: TOKEN });
        const res = await fetch(url(server, "/metrics"), { headers: { "x-metrics-token": TOKEN } });
        expect(res.status).toBe(200);

        const body: any = await res.json();
        expect(body.ok).toBeUndefined();
        expect(typeof body.pid).toBe("number");
        expect(typeof body.uptime).toBe("number");
        expect(body.requests).toMatchObject({ total: expect.any(Number), errors: expect.any(Number) });
        expect(body.memory).toMatchObject({ rss: expect.any(Number) });
        expect(body.cpu).toMatchObject({ cores: expect.any(Number) });
        expect(body.sockets).toMatchObject({ total: expect.any(Number), tenants: expect.any(Object) });
        expect(typeof body.ip).toBe("string");
    });

    it("accepts the same token as `Metrics`, or as a Bearer", async () => {
        const server = serve({ token: TOKEN });

        const metrics = await fetch(url(server, "/metrics"), {
            headers: { Authorization: `Metrics ${TOKEN}` },
        });
        expect(metrics.status).toBe(200);
        expect((await metrics.json()) as any).toHaveProperty("pid");

        const bearer = await fetch(url(server, "/metrics"), {
            headers: { Authorization: `Bearer ${TOKEN}` },
        });
        expect(bearer.status).toBe(200);
    });

    it("is skipped by the JWT gate by name — an invalid Bearer gets METRICS_UNAUTHORIZED, not INVALID_TOKEN", async () => {
        const server = serve({ token: TOKEN });
        const res = await fetch(url(server, "/metrics"), {
            headers: { Authorization: "Bearer not-a-jwt" },
        });
        expect(res.status).toBe(401);
        expect(await res.json()).toMatchObject({ code: "METRICS_UNAUTHORIZED" });
    });

    it("falls back to ANTEROS_METRICS_TOKEN", async () => {
        process.env.ANTEROS_METRICS_TOKEN = "env-metrics-token";
        const server = serve(undefined);

        expect((await fetch(url(server, "/metrics"), {
            headers: { "x-metrics-token": "env-metrics-token" },
        })).status).toBe(200);

        expect((await fetch(url(server, "/metrics"), {
            headers: { "x-metrics-token": TOKEN },
        })).status).toBe(401);
    });
});
