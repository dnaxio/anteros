import { describe, it, expect, beforeAll, afterAll } from "bun:test";
import { createApp } from "../server/hono";
import { formatConfig, cfg } from "../server/config";
import { syncTenants } from "../database/tenant";
import { useRest } from "../database/rest";

/**
 * #02 — `login` / `logout` run before `evaluateAccess`, so `api.access` was never
 * consulted for them: `{ login: false }` silently did nothing.
 *
 * An **explicit** `login` / `logout` rule is now honoured; the wildcard `*` still
 * does not apply to those actions, and a function rule does not require a token
 * (the action is what hands one out).
 */

const TENANT = "session-access";
const DB = "mongodb://localhost:27017/_SESSION_ACCESS_TEST";

let server: any;
let url = "";
let rest: InstanceType<typeof useRest>;

function collectionFor(slug: string, access: any) {
    return {
        _tenant_: TENANT,
        slug,
        fields: [{ name: "email", type: "string" }],
        api: {
            access,
            auth: {
                enabled: true,
                onLogin: async ({ payload, jwt: signer, error }: any) => {
                    if (payload.email === "denied@test") error("Invalid credentials", { status: 401, code: "INVALID_CREDENTIALS" });
                    const token = await signer.sign({ sub: payload.email });
                    return { token, data: { email: payload.email } };
                },
                onLogout: async () => ({ ok: true }),
            },
        },
    };
}

async function login(slug: string, email = "u@test") {
    const res = await fetch(`${url}/api/${TENANT}/collections/${slug}/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ payload: { email, password: "x" } }),
    });
    return { status: res.status, body: (await res.json()) as any };
}

async function logout(slug: string, token?: string) {
    const res = await fetch(`${url}/api/${TENANT}/collections/${slug}/logout`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
        body: JSON.stringify({}),
    });
    return { status: res.status, body: (await res.json()) as any };
}

beforeAll(async () => {
    formatConfig({
        server: { port: 4000, jwt: { secret: "s".repeat(40) }, rateLimit: { enabled: true, max: 1000 } },
        tenants: [{ id: TENANT, dir: "src", database: { uri: DB } }],
    });
    await syncTenants();

    (cfg as any).collections = [
        collectionFor("open", { "*": true }),
        collectionFor("deny", { "*": true, login: false, logout: false }),
        collectionFor("allow", { "*": true, login: true }),
        collectionFor("fn", {
            "*": true,
            login: (ctx: any) => ctx.body?.payload?.email === "ok@test",
        }),
        collectionFor("wildcard-fn", { "*": (ctx: any) => !!ctx.token?.value }),
        collectionFor("wildcard-deny", { "*": false }),
        collectionFor("logout-deny", { login: true, logout: false }),
    ];

    rest = new useRest({ internal: false, tenant_id: TENANT });
    try { await rest.db.dropDatabase(); } catch {}

    server = Bun.serve({ port: 0, fetch: createApp().fetch });
    url = server.url.href.replace(/\/$/, "");
});

afterAll(async () => {
    try { await rest.db.dropDatabase(); } catch {}
    try { server.stop(true); } catch {}
});

describe("#02 — login / logout honour an explicit access rule", () => {
    it("leaves the default alone: no rule → login and logout stay public", async () => {
        const res = await login("open");
        expect(res.status).toBe(200);
        expect((await logout("open", res.body.token)).status).toBe(200);
    });

    it("`login: false` refuses the login with 401 ACCESS_DENIED", async () => {
        const res = await login("deny");
        expect(res.status).toBe(401);
        expect(res.body.code).toBe("ACCESS_DENIED");
    });

    it("`logout: false` refuses the logout", async () => {
        const token = (await login("logout-deny")).body.token;
        expect(typeof token).toBe("string");

        const res = await logout("logout-deny", token);
        expect(res.status).toBe(401);
        expect(res.body.code).toBe("ACCESS_DENIED");
    });

    it("`login: true` allows the login", async () => {
        expect((await login("allow")).status).toBe(200);
    });

    it("a function rule can decide from the payload — without requiring a token", async () => {
        expect((await login("fn", "ok@test")).status).toBe(200);

        const refused = await login("fn", "someone-else@test");
        expect(refused.status).toBe(401);
        expect(refused.body.code).toBe("ACCESS_DENIED");
    });

    it("the wildcard `*` is not applied to login", async () => {
        // a `*` function requiring a token would make login unreachable
        expect((await login("wildcard-fn")).status).toBe(200);
        // a `*: false` does not close login either — only an explicit `login` rule does
        expect((await login("wildcard-deny")).status).toBe(200);
    });

    it("a refused login is not counted by the lockout", async () => {
        const id = "refused@test";
        // reset any previous state
        await rest.db.collection("_login_attempts_").deleteMany({});

        for (let i = 0; i < 6; i++) await login("deny", id);

        const rows = await rest.db.collection("_login_attempts_").find({}).toArray();
        expect(rows.length).toBe(0);
    });
});
