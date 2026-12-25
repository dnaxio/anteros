import { describe, it, expect, beforeAll, afterAll } from "bun:test";
import { createApp } from "../server/hono";
import { formatConfig, cfg } from "../server/config";
import { syncTenants } from "../database/tenant";
import { useRest } from "../database/rest";

/**
 * `$include[].pipeline` — a `$lookup` nested inside the include pipeline
 * (security.include-pipeline-lookup).
 *
 * The pipeline used to be validated without the tenant's allowed collections,
 * and the join guard (`assertJoinedCollectionsAllowed`) never walked it: a
 * nested `$lookup` could reach `_audit_`, `_vars_` or any collection the caller
 * could not read.
 */

const TENANT = "include-guard";
const DB = "mongodb://localhost:27017/_INCLUDE_PIPELINE_TEST";

let rest: InstanceType<typeof useRest>;
let server: any;
let url = "";
let orderId = "";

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
            slug: "orders",
            fields: [{ name: "owner", type: "relationship", relation: { to: "users" } }],
            api: { access: { "*": true } },
        },
        {
            _tenant_: TENANT,
            slug: "users",
            fields: [{ name: "name", type: "string" }],
            api: { access: { "*": true } },
        },
        {
            _tenant_: TENANT,
            slug: "secrets",
            fields: [{ name: "code", type: "string" }],
            api: { access: { "*": false } },
        },
    ];

    rest = new useRest({ internal: false, tenant_id: TENANT });
    const app = createApp();
    server = Bun.serve({ port: 0, fetch: app.fetch });
    url = server.url.href.replace(/\/$/, "");

    for (const name of ["orders", "users", "secrets", "_locks_", "_audit_", "_vars_"]) {
        try { await rest.db.collection(name).drop(); } catch {}
    }
    const user: any = await rest.insertOne("users", { name: "Ada" });
    const order: any = await rest.insertOne("orders", { owner: user._id });
    orderId = order._id;
    await rest.insertOne("secrets", { code: "s3cret" });
});

afterAll(async () => {
    for (const name of ["orders", "users", "secrets", "_locks_", "_audit_", "_vars_"]) {
        try { await rest.db.collection(name).drop(); } catch {}
    }
    try { server.stop(true); } catch {}
});

describe("$include[].pipeline — nested $lookup guard", () => {
    it("refuses a nested $lookup to a collection outside the tenant's declared ones", async () => {
        const res = await call("orders", "find", {
            params: {
                $include: [{
                    localField: "owner", foreignField: "_id", from: "users", as: "own",
                    pipeline: [{ $lookup: { from: "_vars_", localField: "_id", foreignField: "ns", as: "leak" } }],
                }],
            },
        });
        expect([400, 403]).toContain(res.status);
        expect(["UNAUTHORIZED_LOOKUP_TARGET", "LOOKUP_TARGET_FORBIDDEN"]).toContain(res.body.code);
    });

    it("refuses a nested $lookup to an internal/framework collection", async () => {
        const res = await call("orders", "find", {
            params: {
                $include: [{
                    localField: "owner", foreignField: "_id", from: "users", as: "own",
                    pipeline: [{ $lookup: { from: "_audit_", localField: "_id", foreignField: "collection", as: "leak" } }],
                }],
            },
        });
        expect([400, 403]).toContain(res.status);
        expect(["UNAUTHORIZED_LOOKUP_TARGET", "LOOKUP_TARGET_FORBIDDEN"]).toContain(res.body.code);
    });

    it("refuses a nested $lookup to a declared collection the caller cannot read", async () => {
        const res = await call("orders", "find", {
            params: {
                $include: [{
                    localField: "owner", foreignField: "_id", from: "users", as: "own",
                    pipeline: [{ $lookup: { from: "secrets", localField: "_id", foreignField: "_id", as: "leak" } }],
                }],
            },
        });
        expect([400, 401]).toContain(res.status);
    });

    it("still allows a plain $include through a relationship field", async () => {
        const res = await call("orders", "find", { params: { $include: ["owner"] } });
        expect(res.status).toBe(200);
        expect(res.body[0].owner.name).toBe("Ada");
    });

    it("still allows a nested $lookup to a declared, readable collection", async () => {
        const res = await call("orders", "find", {
            params: {
                $include: [{
                    localField: "owner", foreignField: "_id", from: "users", as: "own",
                    pipeline: [{ $lookup: { from: "orders", localField: "_id", foreignField: "_id", as: "mirror" } }],
                }],
            },
        });
        expect(res.status).toBe(200);
        expect(Array.isArray(res.body)).toBe(true);
    });
});
