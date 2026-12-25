import { describe, it, expect, beforeAll, afterAll } from "bun:test";
import { createApp } from "../server/hono";
import { formatConfig, cfg } from "../server/config";
import { syncTenants } from "../database/tenant";
import { useRest } from "../database/rest";
import { jwt } from "../utils/func";

/**
 * #68 — the JWT may come from a cookie, **opt-in**.
 *
 * `onLogin` can `cookies.set("auth_token", token)` but the request middleware used
 * to read only `Authorization: Bearer`. With `server.jwt.cookie: "auth_token"` the
 * cookie becomes a real session cookie; without the option it is still ignored.
 */

const TENANT = "jwt-cookie";
const DB = "mongodb://localhost:27017/_JWT_COOKIE_TEST";
const SECRET = "jwt-cookie-test-secret-0123456789";

let server: any;
let url = "";
let rest: InstanceType<typeof useRest>;

function usersCollection() {
    return {
        _tenant_: TENANT,
        slug: "users",
        fields: [{ name: "email", type: "string" }],
        api: {
            // `find` needs a token (function rule) — a missing token is 401 AUTH_REQUIRED
            access: { "*": true, find: (ctx: any) => !!ctx.token?.value },
            auth: {
                enabled: true,
                onLogin: async ({ payload, jwt: signer, cookies }: any) => {
                    const token = await signer.sign({ sub: payload.email });
                    cookies.set("auth_token", token, { httpOnly: true });
                    return { token, data: { email: payload.email } };
                },
            },
        },
    };
}

async function login(email = "u@test"): Promise<string> {
    const res = await fetch(`${url}/api/${TENANT}/collections/users/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ payload: { email } }),
    });
    return ((await res.json()) as any).token;
}

const findWithCookie = (token: string) =>
    fetch(`${url}/api/${TENANT}/collections/users/find`, {
        method: "POST",
        headers: { Cookie: `auth_token=${token}` },
    });

const findWithHeader = (token: string) =>
    fetch(`${url}/api/${TENANT}/collections/users/find`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
    });

beforeAll(async () => {
    formatConfig({
        server: { port: 4000, jwt: { secret: SECRET }, rateLimit: { enabled: false } },
        tenants: [{ id: TENANT, dir: "src", database: { uri: DB } }],
    });
    await syncTenants();
    (cfg as any).collections = [usersCollection()];

    rest = new useRest({ internal: false, tenant_id: TENANT });
    try { await rest.db.dropDatabase(); } catch {}

    const app = createApp();
    server = Bun.serve({ port: 0, fetch: app.fetch });
    url = server.url.href.replace(/\/$/, "");
});

afterAll(async () => {
    try { await rest.db.dropDatabase(); } catch {}
    try { server.stop(true); } catch {}
    delete (cfg.server.jwt as any).cookie;
});

describe("#68 — cookie token, opt-in", () => {
    it("ignores the cookie when `server.jwt.cookie` is not set", async () => {
        delete (cfg.server.jwt as any).cookie;
        const token = await login("nocookie@test");

        const res = await findWithCookie(token);
        expect(res.status).toBe(401);
        expect(((await res.json()) as any).code).toBe("AUTH_REQUIRED");

        // the same token in the header works
        expect((await findWithHeader(token)).status).toBe(200);
    });

    it("authenticates from the cookie when `server.jwt.cookie` names it", async () => {
        (cfg.server.jwt as any).cookie = "auth_token";
        const token = await login("cookie@test");

        expect((await findWithCookie(token)).status).toBe(200);
    });

    it("rejects an invalid cookie token with INVALID_TOKEN", async () => {
        (cfg.server.jwt as any).cookie = "auth_token";

        const res = await findWithCookie("not-a-token");
        expect(res.status).toBe(401);
        expect(((await res.json()) as any).code).toBe("INVALID_TOKEN");
    });

    it("lets the Authorization header win over the cookie", async () => {
        (cfg.server.jwt as any).cookie = "auth_token";
        const good = await login("header@test");

        // a bogus cookie next to a valid header must not matter
        const res = await fetch(`${url}/api/${TENANT}/collections/users/find`, {
            method: "POST",
            headers: { Authorization: `Bearer ${good}`, Cookie: "auth_token=bogus" },
        });
        expect(res.status).toBe(200);
    });

    it("checks the tenant claim on a cookie token too", async () => {
        (cfg.server.jwt as any).cookie = "auth_token";
        const foreign = await jwt.sign({ sub: "u", tenant: "other-tenant" });

        const res = await findWithCookie(foreign);
        expect(res.status).toBe(401);
        expect(((await res.json()) as any).code).toBe("TENANT_MISMATCH");
    });
});
