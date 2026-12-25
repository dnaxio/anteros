import { describe, it, expect, beforeAll, afterAll } from "bun:test";
import { createApp } from "../server/hono";
import { formatConfig, cfg } from "../server/config";
import { syncTenants } from "../database/tenant";
import { useRest } from "../database/rest";
import { safeFileExtension } from "../lib/files";

/**
 * Upload filename safety (security.upload-ext-sftp-injection).
 *
 * `path.extname(file.name)` kept any character of a multipart filename —
 * `"a.png\n!id\n"` gave `".png\n!id\n"` — and that landed in the `sftp` batch
 * script of `replicate`, where a line starting with `!` is a local shell command.
 */

const TENANT = "fname-safety";
const DB = "mongodb://localhost:27017/_FNAME_SAFETY_TEST";
const SLUG = "docs";

let rest: InstanceType<typeof useRest>;
let server: any;
let url = "";

const PNG = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
    "base64",
);

/** Raw multipart body — lets the filename carry a real LF (a `File` in FormData may normalize it). */
function rawUpload(filename: string): Response {
    const boundary = "----fnameSafety";
    const body = Buffer.concat([
        Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: image/png\r\n\r\n`),
        PNG,
        Buffer.from(`\r\n--${boundary}--\r\n`),
    ]);
    return new Request(`${url}/api/${TENANT}/upload/${SLUG}`, {
        method: "POST",
        headers: { "Content-Type": `multipart/form-data; boundary=${boundary}` },
        body,
    }) as any;
}

beforeAll(async () => {
    formatConfig({
        server: { port: 4000 },
        tenants: [{ id: TENANT, dir: "src", database: { uri: DB } }],
    });
    await syncTenants();

    (cfg as any).fileCollections = [{
        _tenant_: TENANT,
        _isFileCollection_: true,
        slug: SLUG,
        fields: [{ name: "label", type: "string" }],
        upload: { allowedMimeTypes: ["image/png"], maxSize: 5 * 1024 * 1024 },
        storage: { driver: "disk" },
        api: { access: { "*": true } },
    }];

    rest = new useRest({ internal: false, tenant_id: TENANT });
    const app = createApp();
    server = Bun.serve({ port: 0, fetch: app.fetch });
    url = server.url.href.replace(/\/$/, "");

    try { await rest.db.collection(SLUG).drop(); } catch {}
});

afterAll(async () => {
    try { await rest.db.collection(SLUG).drop(); } catch {}
    try {
        const fs = await import("node:fs/promises");
        await fs.rm(`${process.cwd()}/storage/${TENANT}/${SLUG}`, { recursive: true, force: true });
    } catch {}
    try { server.stop(true); } catch {}
});

describe("safeFileExtension", () => {
    it("keeps a plain alphanumeric extension", () => {
        expect(safeFileExtension("photo.png")).toBe(".png");
        expect(safeFileExtension("archive.tar")).toBe(".tar");
    });

    it("drops an extension carrying a newline, a quote or a path", () => {
        expect(safeFileExtension("a.png\n!id\n")).toBe("");
        expect(safeFileExtension("a.p\"ng")).toBe("");
        expect(safeFileExtension("a.png/../x")).toBe("");
        expect(safeFileExtension("noext")).toBe("");
        expect(safeFileExtension("a." + "x".repeat(40))).toBe("");
    });
});

describe("upload — the stored filename never carries a newline", () => {
    it("strips a filename whose extension smuggles `!id` lines", async () => {
        const req = rawUpload("a.png\n!id\n");
        const res = await fetch(req as any);
        expect(res.status).toBe(200);
        const body: any = await res.json();

        expect(body._file.filename).toMatch(/^[0-9a-f]{24}(\.[A-Za-z0-9]{1,16})?$/);
        expect(body._file.filename).not.toContain("\n");
        expect(body._file.filename).not.toContain("!");
        // the original name is kept for display only
        expect(body._file.name).toContain("\n");
    });
});
