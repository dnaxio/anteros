import { describe, it, expect, beforeAll, afterAll } from "bun:test";
import { createApp } from "../server/hono";
import { formatConfig, cfg } from "../server/config";
import { syncTenants } from "../database/tenant";
import { useRest } from "../database/rest";
import { evaluateAccess } from "../server/access";
import * as func from "../utils/func";

/**
 * Prototype pollution through a dotted `$set` key (security.proto-pollution-set).
 *
 * `unflattenKeys` used to assign through `target["__proto__"]`, writing on
 * Object.prototype; `evaluateAccess` then read `access[operation]` down the
 * prototype chain and granted access without a token.
 */

const TENANT = "proto-guard";
const DB = "mongodb://localhost:27017/_PROTO_POLLUTION_TEST";

let rest: InstanceType<typeof useRest>;
let server: any;
let url = "";
let ticketId = "";

async function call(collection: string, action: string, body?: any) {
    const res = await fetch(`${url}/api/${TENANT}/collections/${collection}/${action}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json()) as any };
}

/** Same as `call`, but sends the raw JSON text — a JS literal cannot carry an own `__proto__` key. */
async function callRaw(collection: string, action: string, raw: string) {
    const res = await fetch(`${url}/api/${TENANT}/collections/${collection}/${action}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: raw,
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
            slug: "tickets",
            fields: [{ name: "label", type: "string" }],
            // Anyone may insert/update; nobody may find (no rule for `find`)
            api: { access: { "*": false, insertOne: true, updateOne: true } },
        },
        {
            _tenant_: TENANT,
            slug: "clients",
            fields: [{ name: "name", type: "string" }],
            api: { access: { "*": false } },
        },
    ];

    rest = new useRest({ internal: false, tenant_id: TENANT });
    const app = createApp();
    server = Bun.serve({ port: 0, fetch: app.fetch });
    url = server.url.href.replace(/\/$/, "");

    for (const name of ["tickets", "clients", "_locks_", "_audit_"]) {
        try { await rest.db.collection(name).drop(); } catch {}
    }
    const ticket: any = await rest.insertOne("tickets", { label: "T-1" });
    ticketId = ticket._id;
});

afterAll(async () => {
    for (const name of ["tickets", "clients", "_locks_", "_audit_"]) {
        try { await rest.db.collection(name).drop(); } catch {}
    }
    try { server.stop(true); } catch {}
});

describe("prototype pollution — unflattenKeys", () => {
    it("refuses __proto__ as a whole key and as a dotted segment", () => {
        for (const key of ["__proto__", "__proto__.find", "a.__proto__.find", "constructor.prototype.find"]) {
            expect(() => func.unflattenKeys({ [key]: true }))
                .toThrow(/Unsafe field key/);
        }
        expect(({} as any).find).toBeUndefined();
    });

    it("keeps flattening ordinary dotted keys", () => {
        expect(func.unflattenKeys({ "address.zip": "BP28" })).toEqual({ address: { zip: "BP28" } });
    });

    it("findUnsafeKey walks nested objects and arrays", () => {
        expect(func.findUnsafeKey({ $set: { "a.b": { c: 1 } } })).toBeNull();
        // JSON.parse gives `__proto__` as an **own** key (a JS literal would set the prototype instead)
        expect(func.findUnsafeKey(JSON.parse('{"$set": {"x": [{"__proto__": {}}]}}'))).toBe("__proto__");
        expect(func.findUnsafeKey({ $set: { "a.constructor.x": 1 } })).toBe("a.constructor.x");
    });
});

describe("prototype pollution — evaluateAccess reads own properties only", () => {
    it("does not grant access from a polluted Object.prototype", async () => {
        const access = { "*": false } as any;
        const restStub = {} as any;
        const cStub = {} as any;

        // Before the fix, `access['find']` resolved through Object.prototype.
        (Object.prototype as any).find = true;
        try {
            await expect(evaluateAccess(access, "find", restStub, "Action", cStub))
                .rejects.toMatchObject({ code: "ACCESS_DENIED" });
        } finally {
            delete (Object.prototype as any).find;
        }
    });
});

describe("prototype pollution — HTTP updateOne refuses a prototype key path", () => {
    it("rejects $set {\"__proto__.find\": true} and pollutes nothing", async () => {
        const res = await call("tickets", "updateOne", {
            id: ticketId,
            update: { $set: { "__proto__.find": true } },
        });
        expect(res.status).toBe(400);
        expect(res.body.code).toBe("UNSAFE_FIELD_KEY");
        expect(({} as any).find).toBeUndefined();
    });

    it("rejects a nested __proto__ inside an update", async () => {
        const res = await callRaw(
            "tickets",
            "updateOne",
            `{"id":${JSON.stringify(ticketId)},"update":{"$set":{"label":{"__proto__":{"polluted":1}}}}}`,
        );
        expect(res.status).toBe(400);
        expect(res.body.code).toBe("UNSAFE_FIELD_KEY");
        expect(({} as any).polluted).toBeUndefined();
    });

    it("still accepts a normal $set", async () => {
        const res = await call("tickets", "updateOne", {
            id: ticketId,
            update: { $set: { label: "T-2" } },
        });
        expect(res.status).toBe(200);
        expect((await rest.findOne("tickets", ticketId))?.label).toBe("T-2");
    });
});
