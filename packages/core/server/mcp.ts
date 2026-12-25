import type { Hono, Context } from "hono";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
    ListToolsRequestSchema,
    CallToolRequestSchema,
    ListResourcesRequestSchema,
    ListResourceTemplatesRequestSchema,
    ReadResourceRequestSchema,
    McpError,
    ErrorCode,
} from "@modelcontextprotocol/sdk/types.js";
import { StreamableHTTPTransport } from "@hono/mcp";
import { cfg } from "./config";
import { useRest } from "../database/rest";
import { createAgents } from "../lib/agents";
import { createApi } from "../lib/api";
import { logger } from "../utils/logger";
import type { McpTool, McpResource } from "../types/mcp";
import type { HonoVariables } from "./env";
import { joiToJsonSchema } from "../lib/jsonSchema";
import { patterns } from "../lib/endpoints";
import { evaluateAccess } from "./access";
import { redactPayload } from "../lib/redact";

// The Joi → JSON Schema converter is shared with the agent runtime — a tool
// must look identical whether it is exposed over MCP or to a model.

// ─── URI template matching (users://{id} → params) ───────────────────────

function compileTemplate(template: string): { regex: RegExp; params: string[] } {
    const params: string[] = [];
    const pattern = template.replace(/\{([^}]+)\}/g, (_, name) => {
        params.push(name);
        return '([^/]+)';
    });
    return { regex: new RegExp(`^${pattern}$`), params };
}

function matchUri(uri: string, resources: McpResource[]): { resource: McpResource; params: Record<string, string> } | null {
    // Exact static match first
    const staticMatch = resources.find((r) => r.uri === uri);
    if (staticMatch) return { resource: staticMatch, params: {} };

    // Template match
    for (const resource of resources) {
        if (!resource.uri.includes('{')) continue;
        const { regex, params } = compileTemplate(resource.uri);
        const m = uri.match(regex);
        if (!m) continue;
        const extracted: Record<string, string> = {};
        params.forEach((name, i) => { extracted[name] = m[i + 1] ?? ''; });
        return { resource, params: extracted };
    }
    return null;
}

// ─── MCP server (one fresh instance per request — stateless) ─────────────

/** JSON-RPC code of a refused tool call / resource read (server-defined range). */
const ACCESS_DENIED = -32001;

/** Longest top-level string kept in `operation.input` — a document is not an argument. */
const AUDIT_ARG_MAX = 500;

/** Cap top-level long strings; the audit choke point redacts secrets afterwards. */
function auditArgs(args: Record<string, any>): Record<string, any> {
    const out: Record<string, any> = {};
    for (const [key, value] of Object.entries(args ?? {})) {
        out[key] = typeof value === "string" && value.length > AUDIT_ARG_MAX
            ? `${value.slice(0, AUDIT_ARG_MAX)}… (${value.length} chars)`
            : value;
    }
    return out;
}

/**
 * Arguments as they may appear in the **log file**: redacted first. `logger.file`
 * has no redactor of its own — a client argument called `accessToken` or
 * `clientSecret` used to reach the log in clear.
 */
function logArgs(args: Record<string, any>): Record<string, any> {
    return redactPayload(auditArgs(args)) as Record<string, any>;
}

/**
 * One `_audit_` entry per MCP operation (#28) — the same trail as the HTTP API, so
 * "who called `refund` yesterday" is answerable. Best-effort: a missing database or a
 * failed insert never fails the tool call itself.
 */
async function auditMcp(
    rest: InstanceType<typeof useRest>,
    action: "mcp.tools/call" | "mcp.resources/read",
    collection: string,
    input: Record<string, any>,
    startedAt: number,
    error?: { message: string; code: string },
): Promise<void> {
    await rest.audit.log({
        action,
        collection,
        input,
        duration: Math.round(performance.now() - startedAt),
        ...(error ? { error } : {}),
    }).catch(() => {});
}

/**
 * Evaluate a tool's / resource's `api.access` rule, when it declares one.
 *
 * No block → the endpoint's own authentication is the gate (any authenticated caller
 * of the tenant). A block is **deny-by-default**, like every other `api.access` in the
 * framework: a rule for another operation, or an empty block, refuses this one.
 */
async function assertMcpAccess(
    access: Record<string, boolean | ((ctx: any) => boolean | Promise<boolean>) | undefined> | undefined,
    operation: "call" | "read",
    label: string,
    tenantId: string,
    rest: InstanceType<typeof useRest>,
    c: Context<{ Variables: HonoVariables }>,
    extra: Record<string, any>,
): Promise<void> {
    if (!access) return;
    try {
        await evaluateAccess(access as any, operation, rest, label, c, { tenant: tenantId, ...extra });
    } catch (error: any) {
        throw new McpError(ACCESS_DENIED, error?.message ?? "Access denied");
    }
}

function buildServer(
    tenantId: string,
    tools: McpTool[],
    resources: McpResource[],
    c: Context<{ Variables: HonoVariables }>,
): Server {
    const server = new Server(
        { name: 'anteros-mcp', version: cfg.version ?? '1.0.0' },
        { capabilities: { tools: {}, resources: {} } }
    );

    const ms = (start: number) => Math.round((performance.now() - start) * 10) / 10;

    server.setRequestHandler(ListToolsRequestSchema, async () => {
        const start = performance.now();
        const toolsList = tools.map((t) => ({
            name: t.name,
            title: t.name,
            description: t.description,
            inputSchema: joiToJsonSchema(t.inputSchema),
        }));
        logger.file('MCP tools/list', { method: 'tools/list', tenant: tenantId, count: toolsList.length, duration: ms(start) });
        return { tools: toolsList };
    });

    server.setRequestHandler(CallToolRequestSchema, async (req) => {
        const start = performance.now();
        const tool = tools.find((t) => t.name === req.params.name);
        if (!tool) {
            logger.file('warn', 'MCP tools/call', { method: 'tools/call', tenant: tenantId, tool: req.params.name, error: 'unknown tool', duration: ms(start) });
            throw new McpError(ErrorCode.MethodNotFound, `Unknown tool: ${req.params.name}`);
        }

        const rest = new useRest({ tenant_id: tenantId, internal: false });
        const collection = `_mcp_:${tool.name}`;
        const raw = req.params.arguments ?? {};

        // Access first: a refused caller must not be able to probe the schema
        // (`api.access` on the tool, when declared — denied by default, like everywhere)
        try {
            await assertMcpAccess(tool.api?.access, 'call', `mcp:${tool.name}`, tenantId, rest, c, {
                tool: tool.name,
                args: raw,
            });
        } catch (error: any) {
            await auditMcp(rest, "mcp.tools/call", collection, { args: auditArgs(raw) }, start, {
                message: error?.message ?? "Access denied",
                code: "ACCESS_DENIED",
            });
            throw error;
        }

        const { error, value } = tool.inputSchema.validate(raw, { allowUnknown: false });
        if (error) {
            logger.file('warn', 'MCP tools/call', { method: 'tools/call', tenant: tenantId, tool: req.params.name, args: logArgs(raw), error: 'invalid arguments', duration: ms(start) });
            return {
                content: [{ type: 'text' as const, text: `Invalid arguments: ${error.message}` }],
                isError: true,
            };
        }

        try {
            const result = await tool.exec({
                c,
                rest,
                args: value,
                agents: createAgents(tenantId, rest),
                api: createApi(rest),
            });
            const isError = !!(result as any)?.isError;
            logger[isError ? 'warn' : 'info']('MCP tools/call', { method: 'tools/call', tenant: tenantId, tool: req.params.name, args: logArgs(value), isError, duration: ms(start) });
            await auditMcp(
                rest, "mcp.tools/call", collection, { args: auditArgs(value) }, start,
                isError ? { message: "the tool reported an error", code: "MCP_TOOL_ERROR" } : undefined,
            );
            if (result && Array.isArray(result.content)) return result;
            const text = typeof result === 'string' ? result : JSON.stringify(result);
            return { content: [{ type: 'text' as const, text }] };
        } catch (err: any) {
            logger.file('warn', 'MCP tools/call', { method: 'tools/call', tenant: tenantId, tool: req.params.name, args: logArgs(value), error: err?.message ?? 'unknown', duration: ms(start) });
            await auditMcp(rest, "mcp.tools/call", collection, { args: auditArgs(value) }, start, {
                message: err?.message ?? "unknown",
                code: err?.code ?? "MCP_TOOL_ERROR",
            });
            return {
                content: [{ type: 'text' as const, text: `Error: ${err?.message ?? 'unknown'}` }],
                isError: true,
            };
        }
    });

    server.setRequestHandler(ListResourcesRequestSchema, async () => {
        const start = performance.now();
        const resourcesList = resources
            .filter((r) => !r.uri.includes('{')) // static only; templates are listed separately
            .map((r) => ({
                uri: r.uri,
                name: r.name,
                description: r.description,
                mimeType: r.mimeType,
            }));
        logger.file('MCP resources/list', { method: 'resources/list', tenant: tenantId, count: resourcesList.length, duration: ms(start) });
        return { resources: resourcesList };
    });

    server.setRequestHandler(ListResourceTemplatesRequestSchema, async () => {
        const start = performance.now();
        const templates = resources
            .filter((r) => r.uri.includes('{'))
            .map((r) => ({
                uriTemplate: r.uri,
                name: r.name,
                description: r.description,
                mimeType: r.mimeType,
            }));
        logger.file('MCP resources/templates/list', { method: 'resources/templates/list', tenant: tenantId, count: templates.length, duration: ms(start) });
        return { resourceTemplates: templates };
    });

    server.setRequestHandler(ReadResourceRequestSchema, async (req) => {
        const start = performance.now();
        const uri = req.params.uri;
        const matched = matchUri(uri, resources);
        if (!matched) {
            logger.file('warn', 'MCP resources/read', { method: 'resources/read', tenant: tenantId, uri, error: 'unknown uri', duration: ms(start) });
            throw new McpError(ErrorCode.InvalidParams, `Unknown resource URI: ${uri}`);
        }

        const rest = new useRest({ tenant_id: tenantId, internal: false });
        const collection = `_mcp_:${matched.resource.name}`;
        const input = { uri, params: matched.params };

        try {
            await assertMcpAccess(matched.resource.api?.access, 'read', `mcp:${matched.resource.name}`, tenantId, rest, c, {
                resource: matched.resource.name,
                uri,
            });
        } catch (error: any) {
            await auditMcp(rest, "mcp.resources/read", collection, input, start, {
                message: error?.message ?? "Access denied",
                code: "ACCESS_DENIED",
            });
            throw error;
        }

        try {
            const result = await matched.resource.read({
                c,
                rest,
                agents: createAgents(tenantId, rest),
                api: createApi(rest),
                params: matched.params,
                uri,
            });
            logger.file('MCP resources/read', { method: 'resources/read', tenant: tenantId, uri, resource: matched.resource.name, params: redactPayload(matched.params), duration: ms(start) });
            await auditMcp(rest, "mcp.resources/read", collection, input, start);
            return result;
        } catch (err: any) {
            logger.file('warn', 'MCP resources/read', { method: 'resources/read', tenant: tenantId, uri, error: err?.message ?? 'unknown', duration: ms(start) });
            await auditMcp(rest, "mcp.resources/read", collection, input, start, {
                message: err?.message ?? "unknown",
                code: err?.code ?? "MCP_RESOURCE_ERROR",
            });
            throw new McpError(ErrorCode.InternalError, `Failed to read resource: ${err?.message ?? 'unknown'}`);
        }
    });

    return server;
}

/**
 * Expose each tenant's MCP tools & resources over the Model Context Protocol
 * at `GET/POST /api/:tenant_id/mcp` (Streamable HTTP transport — works with
 * Claude, Cursor, VS Code, and any MCP client).
 */
export function initializeMcp(app: Hono<{ Variables: HonoVariables }>) {
    const toolsByTenant = new Map<string, McpTool[]>();
    for (const tool of cfg.mcpTools ?? []) {
        const list = toolsByTenant.get(tool._tenant_ ?? '') ?? [];
        list.push(tool);
        toolsByTenant.set(tool._tenant_ ?? '', list);
    }
    const resourcesByTenant = new Map<string, McpResource[]>();
    for (const resource of cfg.mcpResources ?? []) {
        const list = resourcesByTenant.get(resource._tenant_ ?? '') ?? [];
        list.push(resource);
        resourcesByTenant.set(resource._tenant_ ?? '', list);
    }

    app.all(patterns.mcp, async (c: Context<{ Variables: HonoVariables }>) => {
        // Origin allowlist (#28): a page on another origin must not be able to drive the
        // endpoint (DNS rebinding). A request without `Origin` — every non-browser MCP
        // client — is left to the token check below.
        const allowedOrigins = cfg.server.mcp?.allowedOrigins;
        if (allowedOrigins?.length && !allowedOrigins.includes("*")) {
            const origin = c.req.header("Origin");
            if (origin && !allowedOrigins.includes(origin)) {
                return c.json({ message: "Origin not allowed", code: "ORIGIN_NOT_ALLOWED" }, 403);
            }
        }

        // Authentication (#28): a verified, non-expired token is required on every MCP
        // request unless `server.mcp.auth` is explicitly `false`. An invalid or expired
        // token never gets here — the global middleware rejects it (#52). Checked before
        // the tenant lookup, so an anonymous caller cannot probe tenant existence.
        if (cfg.server.mcp?.auth !== false) {
            const token = (c as any).get('token') as { value?: string | null; provided?: boolean; expired?: boolean } | undefined;
            if (!token?.provided || !token.value) {
                return c.json({
                    message: token?.expired ? 'Token expired' : 'Authentication required',
                    code: token?.expired ? 'TOKEN_EXPIRED' : 'AUTH_REQUIRED',
                }, 401);
            }
        }

        const tenantId = c.req.param('tenant_id') ?? '';
        const tools = toolsByTenant.get(tenantId) ?? [];
        const resources = resourcesByTenant.get(tenantId) ?? [];
        if (!tools.length && !resources.length) {
            return c.json({ error: `No MCP tools or resources for tenant '${tenantId}'` }, 404);
        }

        const server = buildServer(tenantId, tools, resources, c);
        const transport = new StreamableHTTPTransport();
        await server.connect(transport);
        return transport.handleRequest(c);
    });
}
