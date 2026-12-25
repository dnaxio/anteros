import { describe, it, expect, beforeAll, afterAll } from "bun:test";
import { createApp } from "../server/hono";
import { formatConfig, cfg } from "../server/config";
import { syncTenants } from "../database/tenant";
import { useRest } from "../database/rest";

/**
 * #70 — a `type: "password"` field is private by nature.
 *
 * Its value is a hash: it was only masked when the collection also listed it in
 * `api.privateFields`, so a forgotten entry returned the hash from every read.
 * It is now masked by default (and refused in filters like a private field), and
 * the hash is computed asynchronously (a sync hash froze the event loop for the
 * whole argon2 run — an `insertMany` of N users blocked every other request).
 */

const TENANT = "pwd-field";
const DB = "mongodb://localhost:27017/_PWD_FIELD_TEST";

let server: any;
let url = "";
let rest: InstanceType<typeof useRest>;

beforeAll(async () => {
    formatConfig({
        server: { port: 4000, jwt: { secret: "p".repeat(40) }, rateLimit: { enabled: false } },
        tenants: [{ id: TENANT, dir: "src", database: { uri: DB } }],
    });
    await syncTenants();

    (cfg as any).collections = [
        {
            _tenant_: TENANT,
            slug: "users",
            fields: [
                { name: "email", type: "string" },
                { name: "password", type: "password" },
                { name: "role", type: "string" },
            ],
            // no `privateFields` on purpose — the password type alone must mask it
            api: { access: { "*": true } },
        },
        {
            _tenant_: TENANT,
            slug: "notes",
            fields: [{ name: "title", type: "string" }],
            api: { access: { "*": true } },
        },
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

const call = async (slug: string, action: string, body: any = {}) => {
    const res = await fetch(`${url}/api/${TENANT}/collections/${slug}/${action}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json()) as any };
};

describe("#70 — a password field is masked by default", () => {
    it("stores a hash and never returns it from find / findOne", async () => {
        await call("users", "insertOne", { data: { email: "ada@test", password: "SuperSecret123!", role: "admin" } });

        const found = await call("users", "find", { params: {} });
        expect(found.status).toBe(200);
        expect(found.body[0].email).toBe("ada@test");
        expect(found.body[0].role).toBe("admin");
        expect(found.body[0].password).toBeUndefined();

        const one = await call("users", "findOne", { id: found.body[0]._id });
        expect(one.body.email).toBe("ada@test");
        expect(one.body.password).toBeUndefined();

        // the stored value is a hash, not the plaintext
        const raw = await rest.db.collection("users").findOne({ email: "ada@test" });
        expect(typeof (raw as any).password).toBe("string");
        expect((raw as any).password).not.toBe("SuperSecret123!");
        expect((await Bun.password.verify("SuperSecret123!", (raw as any).password))).toBe(true);
    });

    it("never returns the hash from an aggregate either", async () => {
        const res = await call("users", "aggregate", {
            pipeline: [{ $match: { email: "ada@test" } }, { $project: { email: 1, password: 1 } }],
        });
        expect(res.status).toBe(200);
        expect(res.body[0]?.email).toBe("ada@test");
        expect(res.body[0]?.password).toBeUndefined();
    });

    it("refuses a filter on the password field (no oracle)", async () => {
        const res = await call("users", "find", { params: { $match: { password: { $regex: "^\\$argon" } } } });
        expect(res.status).toBe(400);
        expect(res.body.code).toBe("PRIVATE_FIELD_REFERENCE");
    });

    it("hashes asynchronously — insertMany does not block the event loop", async () => {
        // a timer scheduled before the bulk insert must still tick during the hashing
        let ticked = false;
        const timer = setTimeout(() => { ticked = true; }, 0);
        const res = await call("users", "insertMany", {
            data: Array.from({ length: 6 }, (_, i) => ({ email: `bulk${i}@test`, password: `Secret-${i}-!!!!` })),
        });
        clearTimeout(timer);
        expect(res.status).toBe(200);
        expect(ticked).toBe(true);

        // every row is a distinct hash of its own password (salted, async)
        const raw = await rest.db.collection("users").find({ email: /^bulk/ }).toArray();
        expect(raw.length).toBe(6);
        expect(new Set(raw.map((r: any) => r.password)).size).toBe(6);
    });
});
