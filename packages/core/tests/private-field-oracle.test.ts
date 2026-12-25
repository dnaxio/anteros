import { describe, it, expect, beforeAll, afterAll } from "bun:test";
import { createApp } from "../server/hono";
import { formatConfig, cfg } from "../server/config";
import { syncTenants } from "../database/tenant";
import { useRest } from "../database/rest";

/**
 * `privateFields` oracle through a filter (security.private-fields-oracle).
 *
 * Masking is a response concern: a `$match` on a private field (`{ password:
 * { $regex: '^a' } }`) answers yes/no about the hidden value. The guard used
 * to look only at `$`-prefixed **values**, never at filter **keys**.
 */

const TENANT = "private-oracle";
const DB = "mongodb://localhost:27017/_PRIVATE_ORACLE_TEST";

let rest: InstanceType<typeof useRest>;
let server: any;
let url = "";
let personId = "";

async function call(collection: string, action: string, body?: any) {
    const res = await fetch(`${url}/api/${TENANT}/collections/${collection}/${action}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json()) as any };
}

beforeAll(async () => {
    formatConfig({
        server: { port: 4000 },
        tenants: [{ id: TENANT, dir: "src", database: { uri: DB } }],
    });
    await syncTenants();

    (cfg as any).collections = [
        {
            _tenant_: TENANT,
            slug: "people",
            fields: [
                { name: "name", type: "string" },
                { name: "password", type: "string" },
                { name: "profile", type: "json" },
            ],
            api: { access: { "*": true }, privateFields: ["password"] },
        },
        {
            _tenant_: TENANT,
            slug: "posts",
            fields: [{ name: "author", type: "relationship", relation: { to: "people" } }],
            api: { access: { "*": true } },
        },
    ];

    rest = new useRest({ internal: false, tenant_id: TENANT });
    const app = createApp();
    server = Bun.serve({ port: 0, fetch: app.fetch });
    url = server.url.href.replace(/\/$/, "");

    for (const name of ["people", "posts", "_locks_", "_audit_"]) {
        try { await rest.db.collection(name).drop(); } catch {}
    }
    const doc: any = await rest.insertOne("people", { name: "Ada", password: "hash-ada", profile: { password: "nested" } });
    personId = doc._id;
    await rest.insertOne("posts", { author: personId });
});

afterAll(async () => {
    for (const name of ["people", "posts", "_locks_", "_audit_"]) {
        try { await rest.db.collection(name).drop(); } catch {}
    }
    try { server.stop(true); } catch {}
});

describe("privateFields — filter keys are refused", () => {
    it("refuses a $match on a private field (the regex oracle)", async () => {
        const res = await call("people", "find", { params: { $match: { password: { $regex: "^h" } } } });
        expect(res.status).toBe(400);
        expect(res.body.code).toBe("PRIVATE_FIELD_REFERENCE");
    });

    it("refuses a private field inside $and / $or", async () => {
        const res = await call("people", "find", {
            params: { $match: { $or: [{ name: "Ada" }, { password: "hash-ada" }] } },
        });
        expect(res.status).toBe(400);
        expect(res.body.code).toBe("PRIVATE_FIELD_REFERENCE");
    });

    it("refuses a private field reached through a join alias", async () => {
        const res = await call("posts", "find", {
            params: {
                $include: ["author"],
                $match: { "author.password": { $regex: "^h" } },
            },
        });
        expect(res.status).toBe(400);
        expect(res.body.code).toBe("PRIVATE_FIELD_REFERENCE");
    });

    it("refuses a nested path whose segment is a private field", async () => {
        const res = await call("people", "find", { params: { $match: { "profile.password": "nested" } } });
        expect(res.status).toBe(400);
        expect(res.body.code).toBe("PRIVATE_FIELD_REFERENCE");
    });

    it("still accepts a $match on ordinary fields", async () => {
        const res = await call("people", "find", { params: { $match: { name: "Ada" } } });
        expect(res.status).toBe(200);
        expect(res.body.length).toBe(1);
        expect(res.body[0].password).toBeUndefined(); // response still masked
    });

    it("still accepts one findOne by id", async () => {
        const res = await call("people", "findOne", { id: personId });
        expect(res.status).toBe(200);
        expect(res.body.name).toBe("Ada");
    });
});
