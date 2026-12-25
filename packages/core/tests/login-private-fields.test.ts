import { describe, it, expect, beforeAll, afterAll } from "bun:test";
import { createApp } from "../server/hono";
import { formatConfig, cfg } from "../server/config";
import { syncTenants } from "../database/tenant";
import { useRest } from "../database/rest";

/**
 * Issue #64 — the `login` response must honour `privateFields`.
 *
 * The `login` action returned `{ token, data: authResult.data }` **before** the
 * `privateFields` masking block of the CRUD path: a collection with
 * `privateFields: ["password"]` and the documented `onLogin` returning
 * `data: { user }` from `rest.find` serialised the password hash.
 */

const TENANT = "login-mask";
const DB = "mongodb://localhost:27017/_LOGIN_MASK_TEST";

let rest: InstanceType<typeof useRest>;
let server: any;
let url = "";

async function login(slug: string, email: string, password = "whatever") {
    const res = await fetch(`${url}/api/${TENANT}/collections/${slug}/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ payload: { email, password } }),
    });
    return { status: res.status, body: (await res.json()) as any };
}

beforeAll(async () => {
    formatConfig({
        server: { port: 4000, jwt: { secret: "x".repeat(40) } },
        tenants: [{ id: TENANT, dir: "src", database: { uri: DB } }],
    });
    await syncTenants();

    (cfg as any).collections = [
        {
            _tenant_: TENANT,
            slug: "users",
            fields: [
                { name: "email", type: "string" },
                { name: "password", type: "string" },
                { name: "role", type: "string" },
            ],
            api: {
                access: { "*": false, insertOne: true },
                privateFields: ["password"],
                auth: {
                    enabled: true,
                    onLogin: async ({ rest, payload, jwt }: any) => {
                        const users = await rest.find("users", { $match: { email: payload.email } });
                        const user = users[0];
                        if (!user) throw new Error("Invalid credentials");
                        return { token: await jwt.sign({ sub: user._id, email: user.email }), data: { user } };
                    },
                },
            },
        },
        {
            _tenant_: TENANT,
            slug: "plain",
            fields: [{ name: "email", type: "string" }, { name: "name", type: "string" }],
            api: {
                access: { "*": false, insertOne: true },
                auth: {
                    enabled: true,
                    onLogin: async ({ rest, payload, jwt }: any) => {
                        const [user] = await rest.find("plain", { $match: { email: payload.email } });
                        return { token: await jwt.sign({ sub: user._id }), data: { user } };
                    },
                },
            },
        },
        {
            _tenant_: TENANT,
            slug: "nested",
            fields: [{ name: "email", type: "string" }],
            api: {
                access: { "*": false, insertOne: true },
                privateFields: ["password"],
                auth: {
                    enabled: true,
                    onLogin: async ({ jwt }: any) => ({
                        token: await jwt.sign({ sub: "n1" }),
                        data: { user: { email: "x@example.com", profile: { password: "nested-hash", name: "X" } } },
                    }),
                },
            },
        },
    ];

    rest = new useRest({ internal: true, tenant_id: TENANT });
    for (const name of ["users", "plain", "_locks_", "_audit_"]) {
        try { await rest.db.collection(name).drop(); } catch {}
    }
    await rest.insertOne("users", { email: "ada@example.com", password: "hash-super-secret", role: "admin" });
    await rest.insertOne("plain", { email: "bob@example.com", name: "Bob" });

    const app = createApp();
    server = Bun.serve({ port: 0, fetch: app.fetch });
    url = server.url.href.replace(/\/$/, "");
});

afterAll(async () => {
    for (const name of ["users", "plain", "_locks_", "_audit_"]) {
        try { await rest.db.collection(name).drop(); } catch {}
    }
    try { server.stop(true); } catch {}
});

describe("#64 — the login response honours privateFields", () => {
    it("never returns a private field in the login response", async () => {
        const res = await login("users", "ada@example.com");
        expect(res.status).toBe(200);
        expect(res.body.token).toBeString();
        expect(res.body.data.user.email).toBe("ada@example.com");
        expect(res.body.data.user.password).toBeUndefined();
    });

    it("keeps the private field for an internal read (masking is response-only)", async () => {
        const doc: any = await rest.findOne("users", (await rest.db.collection("users").findOne({ email: "ada@example.com" }) as any)?._id);
        expect(doc?.password).toBeDefined();
    });

    it("leaves collections without privateFields untouched", async () => {
        const res = await login("plain", "bob@example.com");
        expect(res.status).toBe(200);
        expect(res.body.data.user.name).toBe("Bob");
    });

    it("still masks a private field nested in the login data", async () => {
        const res = await login("nested", "x@example.com");
        expect(res.status).toBe(200);
        expect(res.body.data.user.profile.password).toBeUndefined();
        expect(res.body.data.user.profile.name).toBe("X");
    });
});
