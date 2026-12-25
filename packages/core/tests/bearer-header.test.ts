import { describe, it, expect, beforeAll, afterAll } from "bun:test";
import { createApp } from "../server/hono";
import { formatConfig, cfg } from "../server/config";
import { syncTenants } from "../database/tenant";
import { useRest } from "../database/rest";

/**
 * #69 — `Authorization: Bearer <token>` is **parsed**, not string-replaced.
 *
 * The old `header?.replace('Bearer ', '')` stripped the scheme anywhere in the
 * string (`X-Bearer <token>` slipped through) and ignored the RFC 7235 rule that
 * the scheme is case-insensitive (`bearer <token>` was verified whole → 401 on a
 * valid token).
 */

const TENANT = "bearer-parse";
const DB = "mongodb://localhost:27017/_BEARER_PARSE_TEST";

let server: any;
let url = "";
let rest: InstanceType<typeof useRest>;
let token = "";

beforeAll(async () => {
    formatConfig({
        server: { port: 4000, jwt: { secret: "b".repeat(40) }, rateLimit: { enabled: false } },
        tenants: [{ id: TENANT, dir: "src", database: { uri: DB } }],
    });
    await syncTenants();

    (cfg as any).collections = [
        {
            _tenant_: TENANT,
            slug: "users",
            fields: [{ name: "email", type: "string" }],
            api: {
                access: { "*": true, find: (ctx: any) => !!ctx.token?.value },
                auth: {
                    enabled: true,
                    onLogin: async ({ payload, jwt: signer }: any) => {
                        const t = await signer.sign({ sub: payload.email });
                        return { token: t, data: { email: payload.email } };
                    },
                },
            },
        },
    ];

    rest = new useRest({ internal: false, tenant_id: TENANT });
    try { await rest.db.dropDatabase(); } catch {}

    server = Bun.serve({ port: 0, fetch: createApp().fetch });
    url = server.url.href.replace(/\/$/, "");

    const res = await fetch(`${url}/api/${TENANT}/collections/users/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ payload: { email: "u@test" } }),
    });
    token = ((await res.json()) as any).token;
});

afterAll(async () => {
    try { await rest.db.dropDatabase(); } catch {}
    try { server.stop(true); } catch {}
});

const findWithAuthorization = (authorization: string) =>
    fetch(`${url}/api/${TENANT}/collections/users/find`, {
        method: "POST",
        headers: { Authorization: authorization },
    });

describe("#69 — Authorization header parsing", () => {
    it("accepts the canonical `Bearer <token>`", async () => {
        expect((await findWithAuthorization(`Bearer ${token}`)).status).toBe(200);
    });

    it("accepts the scheme case-insensitively (RFC 7235)", async () => {
        expect((await findWithAuthorization(`bearer ${token}`)).status).toBe(200);
        expect((await findWithAuthorization(`BEARER ${token}`)).status).toBe(200);
        expect((await findWithAuthorization(`BeArEr ${token}`)).status).toBe(200);
    });

    it("tolerates extra whitespace after the scheme", async () => {
        expect((await findWithAuthorization(`Bearer   ${token}`)).status).toBe(200);
    });

    it("does not strip `Bearer ` from the middle of the header", async () => {
        // the old `replace('Bearer ', '')` turned this into a valid token
        const res = await findWithAuthorization(`X-Bearer ${token}`);
        expect(res.status).toBe(401);
        // no scheme matched → no token at all (not an invalid one)
        expect(((await res.json()) as any).code).toBe("AUTH_REQUIRED");
    });

    it("refuses an unknown scheme carrying the token", async () => {
        expect((await findWithAuthorization(`Basic ${token}`)).status).toBe(401);
    });
});
