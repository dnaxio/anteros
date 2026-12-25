import { describe, it, expect, beforeAll, afterAll } from "bun:test";
import { rmSync } from "node:fs";
import path from "node:path";
import { Agent } from "../index";
import { formatConfig, cfg } from "../server/config";
import { syncTenants } from "../database/tenant";
import { fakeProvider, type Fake } from "./fixtures/fake-provider";

/**
 * F02c follow-up — a hosted-code artifact with a downloadable URL is copied into
 * a **file collection** (metadata + bytes), and the result carries `stored`.
 *
 * The provider is untrusted input: an artifact that points to a private address
 * (SSRF) or declares an active MIME type (stored XSS) must stay a bare reference.
 */

const TENANT = "agent-artifacts";
const DB = "mongodb://localhost:27017/_AGENT_ARTIFACTS";
/** 1×1 PNG — a valid image, magic bytes included. */
const PNG = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
    "base64",
);

let provider: Fake;
let images: any;
let imageUrl = "";
/** What the fake provider reports as the hosted-code artifact. */
let artifact: { url: string; mime: string };
let downloads = 0;

beforeAll(async () => {
    formatConfig({
        server: { port: 4000 },
        tenants: [{ id: TENANT, dir: ".", database: { uri: DB } }],
    } as any);
    await syncTenants();
    // A file collection is declared by the tenant; the test states it directly
    cfg.fileCollections = [{ slug: "artifacts", _tenant_: TENANT } as any];

    images = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        fetch: (req) => {
            if (new URL(req.url).pathname === "/graph.png") {
                downloads += 1;
                return new Response(PNG, { headers: { "Content-Type": "image/png" } });
            }
            return new Response("not found", { status: 404 });
        },
    });
    imageUrl = `http://127.0.0.1:${images.port}/graph.png`;
    artifact = { url: imageUrl, mime: "image/png" };

    provider = fakeProvider(() => Response.json({
        id: "resp_1",
        status: "completed",
        model: "test-model",
        output: [
            {
                type: "code_interpreter_call",
                id: "ci_1",
                status: "completed",
                outputs: [{ type: "image", url: artifact.url, mime_type: artifact.mime }],
            },
            { type: "message", role: "assistant", content: [{ type: "output_text", text: "done" }] },
        ],
        usage: { input_tokens: 4, output_tokens: 2, total_tokens: 6 },
    }));
});

afterAll(async () => {
    try { provider?.stop(); } catch { /* already stopped */ }
    try { images?.stop(true); } catch { /* already stopped */ }
    try { cfg.fileCollections = []; } catch { /* noop */ }
    const tenant: any = cfg.tenants?.[0];
    try { await tenant?.database?.db?.dropDatabase(); } catch { /* already gone */ }
    try { await tenant?.database?.client?.close(); } catch { /* already gone */ }
    rmSync(path.join(process.cwd(), "storage", TENANT), { recursive: true, force: true });
});

function makeAgent(codeExecution: any): Agent {
    return new Agent({
        id: "artifacts",
        description: "Stores hosted-code artifacts.",
        instructions: "You run code.",
        _tenant_: TENANT,
        provider: {
            model: "test-model",
            apiKey: "test-key",
            protocol: "openai-responses",
            baseUrl: provider.url,
            options: { retries: 0 },
            capabilities: { codeExecution },
        },
    } as any);
}

async function storedCount(): Promise<number> {
    const tenant: any = cfg.tenants?.[0];
    return tenant.database.db.collection("artifacts").countDocuments();
}

describe("hosted artifacts — stored in a file collection", () => {
    it("downloads the image, uploads it, and exposes the stored file", async () => {
        artifact = { url: imageUrl, mime: "image/png" };
        const agent = makeAgent({ collection: "artifacts", allowPrivateUrl: true });

        const result = await agent.generate("fais un graphe");
        expect(result.text).toBe("done");

        const saved = result.artifacts?.[0];
        expect(saved?.kind).toBe("image");
        expect(saved?.stored?.id).toBeTruthy();
        expect(saved?.stored?.filename).toMatch(/\.png$/);
        expect(saved?.stored?.url).toContain("/files/artifacts/");
        expect(await storedCount()).toBe(1);
    });

    it("keeps a private-host artifact as a reference — no download, no upload", async () => {
        artifact = { url: imageUrl, mime: "image/png" };
        const before = downloads;
        const agent = makeAgent({ collection: "artifacts" });

        const result = await agent.generate("fais un graphe");
        expect(result.artifacts?.[0]?.stored).toBeUndefined();
        expect(result.artifacts?.[0]?.url).toBe(imageUrl);
        expect(downloads).toBe(before);
        expect(await storedCount()).toBe(1);
    });

    it("refuses an active MIME type (stored XSS) — no download, no upload", async () => {
        artifact = { url: imageUrl, mime: "text/html" };
        const before = downloads;
        const agent = makeAgent({ collection: "artifacts", allowPrivateUrl: true });

        const result = await agent.generate("fais un graphe");
        expect(result.artifacts?.[0]?.stored).toBeUndefined();
        expect(downloads).toBe(before);
        expect(await storedCount()).toBe(1);
    });
});
