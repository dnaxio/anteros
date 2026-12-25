import { describe, it, expect, afterAll } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { REDACTED, isSensitiveKey, redactKeys, redactPayload } from "../lib/redact";
import { cfg } from "../server/config";
import { define, v } from "../index";
import { createApp } from "../server/hono";
import { logger } from "../utils/logger";

/**
 * Redaction — camelCase keys and MCP log arguments (security.redaction-camelcase).
 *
 * `isSensitiveKey` lower-cased `accessToken` to `accesstoken`, which is not in
 * `DEFAULT_REDACT_KEYS` (`access_token` is) — the value went through in clear.
 * And `logger.file` has no redactor: `server/mcp.ts` logged `{ args: value }`.
 */

const DIR = path.join(import.meta.dir, ".tmp-redact-camel");

afterAll(() => {
    try { fs.rmSync(DIR, { recursive: true, force: true }); } catch {}
    logger.configure({ console: false, file: false });
    delete (cfg.server as any).audit;
});

describe("isSensitiveKey — camelCase and header variants", () => {
    it("matches camelCase spellings of the default keys", () => {
        const keys = redactKeys()!;
        for (const name of ["accessToken", "idToken", "refreshToken", "authToken", "apiKey", "clientSecret", "proxy-authorization", "X-Api-Key"]) {
            expect({ name, sensitive: isSensitiveKey(name, keys) }).toEqual({ name, sensitive: true });
        }
    });

    it("does not match a substring", () => {
        const keys = redactKeys()!;
        expect(isSensitiveKey("monkey", keys)).toBe(false);
        expect(isSensitiveKey("name", keys)).toBe(false);
    });

    it("redacts a camelCase key at any depth (including deep nesting)", () => {
        const payload = { a: { b: { c: { d: { e: { f: { g: { h: { i: { j: { accessToken: "tok" } } } } } } } } } } };
        const out: any = redactPayload(payload);
        expect(out.a.b.c.d.e.f.g.h.i.j.accessToken).toBe(REDACTED);
        expect(redactPayload({ clientSecret: "s" })).toEqual({ clientSecret: REDACTED });
        expect(redactPayload({ "proxy-authorization": "Bearer x" })).toEqual({ "proxy-authorization": REDACTED });
    });

    it("normalises a configured key the same way", () => {
        (cfg.server as any).audit = { redact: ["accessCode"] };
        try {
            const keys = redactKeys()!;
            expect(isSensitiveKey("accessCode", keys)).toBe(true);
            expect(redactPayload({ accessCode: "1234" })).toEqual({ accessCode: REDACTED });
        } finally {
            delete (cfg.server as any).audit;
        }
    });
});

describe("MCP logs — arguments are redacted before `logger.file`", () => {
    it("never writes an accessToken argument in clear", async () => {
        logger.configure({ dir: path.join(DIR, "mcp"), file: true, console: false, level: "info" });

        (cfg as any).tenants = [{ id: "redact-mcp", dir: "src", database: { uri: "mongodb://localhost:27017/none" } }];
        (cfg as any).mcpTools = [define.McpTool({
            name: "sync_drive",
            description: "test tool",
            inputSchema: v.object({ fileId: v.string(), accessToken: v.string().required() }),
            exec: async () => ({ content: [{ type: "text", text: "ok" }] }),
        })];
        (cfg as any).mcpTools[0]._tenant_ = "redact-mcp";
        // the global config is shared by every test file in the run — put it back
        const prevMcp = (cfg.server as any).mcp;
        const prevRateLimit = (cfg.server as any).rateLimit;
        (cfg.server as any).mcp = { auth: false };
        (cfg.server as any).rateLimit = undefined;

        const app = createApp();
        const server = Bun.serve({ port: 0, fetch: app.fetch });
        const url = server.url.href.replace(/\/$/, "");
        try {
            const res = await fetch(`${url}/api/redact-mcp/mcp`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    jsonrpc: "2.0", id: 1, method: "tools/call",
                    params: { name: "sync_drive", arguments: { fileId: "abc", accessToken: "ya29.SUPER-SECRET" } },
                }),
            });
            expect(res.status).toBe(200);
            await res.text();
        } finally {
            server.stop(true);
            (cfg.server as any).mcp = prevMcp;
            (cfg.server as any).rateLimit = prevRateLimit;
        }

        await logger.flush();
        await Bun.sleep(10);

        const file = path.join(DIR, "mcp", "app.log");
        const raw = fs.readFileSync(file, "utf-8");
        expect(raw).not.toContain("ya29.SUPER-SECRET");
        expect(raw).toContain(REDACTED);
        const line = raw.trim().split("\n").map((l) => JSON.parse(l))
            .find((l) => l.msg === "MCP tools/call" && l.args);
        expect(line?.args?.accessToken).toBe(REDACTED);
        expect(line?.args?.fileId).toBe("abc");
    });
});
