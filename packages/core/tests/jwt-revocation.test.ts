import { describe, it, expect, beforeAll, afterAll } from "bun:test";
import { createApp } from "../server/hono";
import { formatConfig, cfg } from "../server/config";
import { syncTenants } from "../database/tenant";
import { useRest } from "../database/rest";
import { jwt } from "../utils/func";
import { createApi } from "../lib/api";
import { REVOKED_COLLECTION, isTokenRevoked, resetRevocationCache } from "../lib/tokenRevocation";

/**
 * #66 — token revocation.
 *
 * A JWT stays valid until its `exp`; `logout` used to clear the cookie and leave the
 * token valid. Every token now carries a `jti`; `logout` (and `jwt.revoke` /
 * `api.tokens.revoke`) records it in `_revoked_`, `api.tokens.revokeAll(sub)` covers
 * every token of a subject, and the token middleware answers `401 TOKEN_REVOKED`.
 */

const TA = "revoc-a";
const TB = "revoc-b";
const DB_A = "mongodb://localhost:27017/_REVOC_A";
const DB_B = "mongodb://localhost:27017/_REVOC_B";
const SECRET = "revoc-test-secret-0123456789abcdef";

let server: any;
let url = "";
let restA: InstanceType<typeof useRest>;
let restB: InstanceType<typeof useRest>;

function collectionFor(tenant: string) {
    return {
        _tenant_: tenant,
        slug: "users",
        fields: [{ name: "email", type: "string" }],
        api: {
            access: { "*": true },
            auth: {
                enabled: true,
                onLogin: async ({ payload, jwt: signer }: any) => {
                    const token = await signer.sign({ sub: payload.email });
                    return { token, data: { email: payload.email } };
                },
                onLogout: async () => ({ ok: true }),
            },
        },
    };
}

async function login(tenant: string, email = "u@test"): Promise<string> {
    const res = await fetch(`${url}/api/${tenant}/collections/users/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ payload: { email } }),
    });
    const body: any = await res.json();
    return body.token;
}

const withToken = (path: string, token?: string, method = "POST") =>
    fetch(`${url}${path}`, { method, headers: token ? { Authorization: `Bearer ${token}` } : {} });

beforeAll(async () => {
    formatConfig({
        server: { port: 4000, jwt: { secret: SECRET, revocation: true }, rateLimit: { enabled: false } },
        tenants: [
            { id: TA, dir: "src", database: { uri: DB_A } },
            { id: TB, dir: "src", database: { uri: DB_B } },
        ],
    });
    await syncTenants();
    (cfg as any).collections = [collectionFor(TA), collectionFor(TB)];

    restA = new useRest({ internal: false, tenant_id: TA });
    restB = new useRest({ internal: false, tenant_id: TB });
    try { await restA.db.dropDatabase(); } catch {}
    try { await restB.db.dropDatabase(); } catch {}

    const app = createApp();
    server = Bun.serve({ port: 0, fetch: app.fetch });
    url = server.url.href.replace(/\/$/, "");
});

afterAll(async () => {
    try { await restA.db.dropDatabase(); } catch {}
    try { await restB.db.dropDatabase(); } catch {}
    try { server.stop(true); } catch {}
});

describe("JWT — revocation (#66)", () => {
    it("stamps every token with a unique `jti`", async () => {
        const a = await login(TA);
        const b = await login(TA);
        const va = await jwt.verify(a);
        const vb = await jwt.verify(b);

        expect(typeof va.value?.jti).toBe("string");
        expect(va.value?.jti).not.toBe(vb.value?.jti);
    });

    it("revokes the token presented at `logout` — the other tokens still work", async () => {
        const token = await login(TA, "logout@test");
        const other = await login(TA, "logout@test");

        expect((await withToken(`/api/${TA}/collections/users/find`, token)).status).toBe(200);

        const out = await withToken(`/api/${TA}/collections/users/logout`, token);
        expect(out.status).toBe(200);

        const after = await withToken(`/api/${TA}/collections/users/find`, token);
        expect(after.status).toBe(401);
        expect(((await after.json()) as any).code).toBe("TOKEN_REVOKED");

        // the second token of the same subject is untouched
        expect((await withToken(`/api/${TA}/collections/users/find`, other)).status).toBe(200);

        // …and the revocation is a row in `_revoked_`
        const rows = await restA.db.collection(REVOKED_COLLECTION).find({ type: "jti", sub: "logout@test" }).toArray();
        expect(rows.length).toBeGreaterThanOrEqual(1);
    });

    it("accepts a fresh login after the token was revoked", async () => {
        const token = await login(TA, "again@test");
        await withToken(`/api/${TA}/collections/users/logout`, token);

        // login stays reachable with the revoked token — it is how a client replaces it
        const fresh = await login(TA, "again@test");
        expect((await withToken(`/api/${TA}/collections/users/find`, fresh)).status).toBe(200);
    });

    it("`jwt.revoke(token)` revokes a token by value", async () => {
        const token = await login(TA, "byvalue@test");
        const result = await jwt.revoke(token);
        expect(result.revoked).toBe(true);

        const res = await withToken(`/api/${TA}/collections/users/find`, token);
        expect(res.status).toBe(401);
        expect(((await res.json()) as any).code).toBe("TOKEN_REVOKED");
    });

    it("`api.tokens.revoke(token)` (internal API) revokes one token of its tenant only", async () => {
        const api = createApi(restA);
        const token = await login(TA, "api@test");

        const result = await api.tokens.revoke(token);
        expect(result.revoked).toBe(true);

        expect((await withToken(`/api/${TA}/collections/users/find`, token)).status).toBe(401);
        expect(await api.tokens.isRevoked(token)).toBe(true);

        // a token of another tenant is not revocable from this tenant's api
        const other = await login(TB, "api@test");
        await expect(api.tokens.revoke(other)).rejects.toMatchObject({ code: "TENANT_MISMATCH" });
        expect((await withToken(`/api/${TB}/collections/users/find`, other)).status).toBe(200);
    });

    it("`api.tokens.revokeAll(sub)` revokes every token of a subject — a later login is valid", async () => {
        const api = createApi(restA);
        const first = await login(TA, "all@test");
        const second = await login(TA, "all@test");
        const bystander = await login(TA, "bystander@test");

        await api.tokens.revokeAll("all@test");

        expect((await withToken(`/api/${TA}/collections/users/find`, first)).status).toBe(401);
        expect((await withToken(`/api/${TA}/collections/users/find`, second)).status).toBe(401);
        expect((await withToken(`/api/${TA}/collections/users/find`, bystander)).status).toBe(200);

        // a token issued after the revocation is valid (it replaces the old ones)
        await Bun.sleep(1100);
        const fresh = await login(TA, "all@test");
        expect((await withToken(`/api/${TA}/collections/users/find`, fresh)).status).toBe(200);
    });

    it("isTokenRevoked reads the `jti` and `sub` rows", async () => {
        const token = await login(TA, "row@test");
        const { value } = await jwt.verify(token);
        expect(await isTokenRevoked(TA, value)).toBe(false);

        await jwt.revoke(token);
        expect(await isTokenRevoked(TA, value)).toBe(true);
    });
});

describe("JWT — revocation is opt-in: no per-request lookup by default (#66)", () => {
    const setRevocation = (value: any) => {
        (cfg.server as any).jwt = { ...(cfg.server as any).jwt, revocation: value };
    };

    afterAll(() => {
        setRevocation(true); // restore the suite's setting
        delete (cfg.server as any).jwt.onVerify;
    });

    it("does NOT check `_revoked_` unless `server.jwt.revocation` is set", async () => {
        setRevocation(undefined);

        const token = await login(TA, "optin@test");
        await withToken(`/api/${TA}/collections/users/logout`, token);

        // the record exists (logout always records it)…
        const { value } = await jwt.verify(token);
        expect(await isTokenRevoked(TA, value)).toBe(true);

        // … but the framework does not pay a lookup per request unless asked
        expect((await withToken(`/api/${TA}/collections/users/find`, token)).status).toBe(200);

        // opt in → the very same token is refused
        setRevocation(true);
        const res = await withToken(`/api/${TA}/collections/users/find`, token);
        expect(res.status).toBe(401);
        expect(((await res.json()) as any).code).toBe("TOKEN_REVOKED");
    });

    it("`server.jwt.onVerify` rejects the request with `TOKEN_REJECTED`", async () => {
        const token = await login(TA, "hook@test");

        // the app decides — e.g. a Redis deny-list, a session table…
        (cfg.server as any).jwt = { ...(cfg.server as any).jwt, onVerify: async (ctx: any) => ctx.decoded.sub !== "hook@test" };

        const denied = await withToken(`/api/${TA}/collections/users/find`, token);
        expect(denied.status).toBe(401);
        expect(((await denied.json()) as any).code).toBe("TOKEN_REJECTED");

        // another subject passes
        const other = await login(TA, "ok@test");
        expect((await withToken(`/api/${TA}/collections/users/find`, other)).status).toBe(200);

        // a throwing hook rejects too (fail closed)
        (cfg.server as any).jwt = { ...(cfg.server as any).jwt, onVerify: async () => { throw new Error("store down"); } };
        expect((await withToken(`/api/${TA}/collections/users/find`, other)).status).toBe(401);

        delete (cfg.server as any).jwt.onVerify;
    });

    it("`cacheTtlMs` keeps a `not revoked` answer for that long", async () => {
        resetRevocationCache();
        setRevocation({ enabled: true, cacheTtlMs: 60_000 });
        try {
            const token = await login(TA, "cached@test");
            expect((await withToken(`/api/${TA}/collections/users/find`, token)).status).toBe(200);

            await createApi(restA).tokens.revoke(token);

            // the cached "not revoked" still answers — the trade-off of the cache
            expect((await withToken(`/api/${TA}/collections/users/find`, token)).status).toBe(200);

            // drop the cache → the revocation is seen
            resetRevocationCache();
            expect((await withToken(`/api/${TA}/collections/users/find`, token)).status).toBe(401);
        } finally {
            setRevocation(true);
            resetRevocationCache();
        }
    });
});
