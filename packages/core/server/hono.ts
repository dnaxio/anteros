import { Hono, type Context } from "hono";
import { cors } from "hono/cors"
import { compress } from 'hono/compress'
import { ipRestriction } from "hono/ip-restriction"
import { bodyLimit } from "hono/body-limit"
import { secureHeaders } from "hono/secure-headers"
import { getCookie } from "hono/cookie"
import { HTTPException } from "hono/http-exception"
import { getConnInfo } from "hono/bun"
import type { ConnInfo, GetConnInfo } from "hono/conninfo"
import { Redis } from "ioredis"
import { cfg } from "./config"
import { corsOptions } from "./cors"
import { resolveClientIp as resolveClientIpFrom } from "./clientIp"
import { rateLimit, createRedisStore, createMemoryStore, type RateLimitStore } from "./security"
import { initializeRoutes } from "./routes";
import { patterns } from "../lib/endpoints";
import { asyncContextStorage, requestCtxStorage } from "../lib/asyncContextStorage";
import { initializeApi } from "./api";
import { initializeAgents } from "./agents";
import { initializeMcp } from "./mcp";
import { getGlobalMiddlewares } from "../lib/middleware";
import { jwt } from "../utils/func";
import { DEFAULT_REDACT_KEYS, isSensitiveKey, redactKeys } from "../lib/redact";
import { AppError } from "../lib/error";
import { getMetrics } from "./metrics";
import { socketStats } from "../lib/sockets";
import { replicationMetrics } from "../database/replication";
import { metricsToken, tokenMatches } from "./metricsAuth";
import { isTokenRevoked, revocationEnabled } from "../lib/tokenRevocation";
import { logger } from "../utils/logger";
import type { HonoVariables } from "./env";

/**
 * Caddy-style header collection (array values); sensitive headers stripped
 * (`authorization`, `cookie`, `proxy-authorization`, `set-cookie`).
 */
/** Request bodies are only read on demand (`logging.http.body`) — textual content types only. */
type CapturedBody = { value: string; bytes: number; truncated: boolean };

const TEXTUAL_BODY = /(^text\/)|json|xml|x-www-form-urlencoded|graphql/i;

/** Methods whose body is captured by default (`logging.http.methods` overrides). */
const DEFAULT_CAPTURE_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'];

async function captureBody(res: { body: ReadableStream<Uint8Array> | null }, maxBytes: number): Promise<CapturedBody | undefined> {
    if (!res.body) return undefined;
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let captured = 0;
    let truncated = false;

    for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;

        const remaining = maxBytes - captured;
        if (value.byteLength > remaining) {
            chunks.push(value.subarray(0, remaining));
            captured = maxBytes;
            truncated = true;
            await reader.cancel().catch(() => {});
            break;
        }

        chunks.push(value);
        captured += value.byteLength;

        if (captured === maxBytes) {
            const next = await reader.read();
            if (!next.done) truncated = true;
            await reader.cancel().catch(() => {});
            break;
        }
    }

    const buffer = new Uint8Array(captured);
    let offset = 0;
    for (const chunk of chunks) {
        buffer.set(chunk, offset);
        offset += chunk.byteLength;
    }
    return { value: new TextDecoder().decode(buffer), bytes: captured, truncated };
}

export function collectHeaders(h: Headers): Record<string, string[]> {
    const EXCLUDE = ['authorization', 'cookie', 'proxy-authorization', 'set-cookie'];
    const keys = redactKeys() ?? new Set(DEFAULT_REDACT_KEYS.map((key) => key.toLowerCase()));
    const out: Record<string, string[]> = {};
    for (const [name, value] of h.entries()) {
        const key = name.toLowerCase();
        if (EXCLUDE.includes(key) || isSensitiveKey(key, keys)) continue;
        out[key] = [value];
    }
    return out;
}

/** Redact sensitive query-string parameters before they reach the access log. */
export function redactUri(uri: string): string {
    const separator = uri.indexOf('?');
    if (separator === -1) return uri;
    const pathname = uri.slice(0, separator);
    const keys = redactKeys() ?? new Set(DEFAULT_REDACT_KEYS.map((key) => key.toLowerCase()));
    const params = new URLSearchParams(uri.slice(separator + 1));
    let changed = false;
    for (const name of [...params.keys()]) {
        if (isSensitiveKey(name, keys)) {
            params.set(name, '[redacted]');
            changed = true;
        }
    }
    if (!changed) return uri;
    return `${pathname}?${params.toString()}`;
}

// ─── Redis-backed rate limiting (C3) ─────────────────────────────────────────
// Lazy singleton: created once per process and reused across createApp() calls.
// Each increment falls back to the in-memory store if Redis is unavailable,
// so the limiter keeps working during a Redis outage.
let redisRateLimitStore: RateLimitStore | null | undefined;
let redisRateLimitSignature: string | undefined;

function getRedisRateLimitStore(): RateLimitStore | null {
    const rl = cfg.server.rateLimit;
    // Re-evaluate only when the rate-limit config or Redis env vars change,
    // so multiple createApp() calls (tests, hot reload) reuse the same client.
    const signature = JSON.stringify([
        rl?.useRedis,
        rl?.redis,
        process.env.REDIS_URL,
        process.env.REDIS_HOST,
        process.env.REDIS_PORT,
        process.env.REDIS_PASSWORD,
    ]);
    if (redisRateLimitSignature === signature && redisRateLimitStore !== undefined) return redisRateLimitStore;
    redisRateLimitSignature = signature;

    if (!rl) {
        redisRateLimitStore = null;
        return null;
    }

    // Redis is used AUTOMATICALLY when connection info is present (rateLimit.redis
    // block or REDIS_* env vars) — no need for useRedis: true.
    //   - useRedis: false  → force the in-memory store
    //   - useRedis: true   → force Redis even without connection info (localhost)
    //   - unset            → auto: Redis if configured, else memory
    const conn = rl.redis ?? {};
    const hasRedisConfig =
        Boolean(conn.url || conn.host || conn.port || conn.password) ||
        Boolean(process.env.REDIS_URL || process.env.REDIS_HOST || process.env.REDIS_PORT || process.env.REDIS_PASSWORD);
    const useRedis = rl.useRedis === true || (rl.useRedis !== false && hasRedisConfig);

    if (!useRedis) {
        redisRateLimitStore = null;
        return null;
    }

    try {
        const conn = rl.redis ?? {};
        // Stop reconnecting after a few attempts: a dead Redis must not spam logs
        // or keep the process alive — the limiter falls back to memory meanwhile.
        const retryStrategy = (times: number) => (times > 5 ? null : Math.min(times * 500, 3000));
        const client = conn.url
            ? new Redis(conn.url, { retryStrategy, maxRetriesPerRequest: 2 })
            : new Redis({
                host: conn.host ?? process.env.REDIS_HOST ?? 'localhost',
                port: conn.port ?? (Number(process.env.REDIS_PORT) || 6379),
                password: conn.password ?? process.env.REDIS_PASSWORD,
                retryStrategy,
                maxRetriesPerRequest: 2,
            });
        let errorLogged = false;
        client.on('error', (err) => {
            if (errorLogged) return;
            errorLogged = true;
            console.error('[rateLimit] Redis connection error:', err?.message);
        });

        const redisStore = createRedisStore(client);
        const memoryFallback = createMemoryStore();
        redisRateLimitStore = {
            async increment(key: string, windowMs: number) {
                try {
                    return await redisStore.increment(key, windowMs);
                } catch (err: any) {
                    console.error('[rateLimit] Redis store failed, falling back to in-memory:', err?.message);
                    return memoryFallback.increment(key, windowMs);
                }
            },
        };
        console.log('[rateLimit] store: Redis (with in-memory fallback)');
    } catch (err: any) {
        console.error('[rateLimit] Redis init failed, using in-memory store:', err?.message);
        redisRateLimitStore = null;
    }
    return redisRateLimitStore;
}

/** Strip brackets / port and refuse anything that is not a literal IP. */
function resolveClientIp(c: Context, socketIp?: string): string {
    return resolveClientIpFrom(c.req.raw.headers, socketIp);
}

function createApp(): Hono<{ Variables: HonoVariables }> {
    const app = new Hono<{ Variables: HonoVariables }>();
    // One CORS policy for every HTTP surface (the API and the socket engine path)
    const policy = corsOptions();

    // Global error handler — maps AppError thrown by user routes, global
    // middlewares and useRest to their proper status/code/message.
    // (API routes keep their own errorResponse() for backward compat.)
    app.onError((err, c) => {
        // Let Hono's HTTPException respond with its own status (401/413/…)
        if (err instanceof HTTPException) {
            return err.getResponse();
        }

        const isAppError = err instanceof AppError;
        // Always log unexpected errors (default Hono behavior preserved)
        if (!isAppError) console.error(err);

        const status = isAppError ? Number(err.status) || 500 : 500;
        return c.json({
            message: isAppError ? err.message : 'Internal server error',
            code: isAppError ? err.code : 'INTERNAL_SERVER_ERROR',
            meta: isAppError ? err.meta : undefined,
        }, status as any);
    });

    // ── Client IP: resolved once per request and shared by all middlewares ──
    // getConnInfo(c) = server.requestIP() → the real socket address. Proxy headers
    // (CF-Connecting-IP / X-Forwarded-For) are ONLY trusted when cfg.server.trustProxy
    // is explicitly enabled, otherwise they are spoofable.
    // getConnInfo throws when the app runs outside a real Bun.serve (e.g. app.request()
    // in tests) → fall back to an empty address.
    const safeGetConnInfo = (c: Context): ConnInfo => {
        try {
            return getConnInfo(c);
        } catch {
            return { remote: {} };
        }
    };

    app.use(async (c, next) => {
        const connInfo = safeGetConnInfo(c);
        c.set('connInfo', connInfo);
        c.set('clientIp', resolveClientIp(c, connInfo.remote.address));
        await next();
    });

    // Access log — registered before /health & routes so EVERY request is logged.
    // Runs around the async-context middleware, so traceId/tenant are readable here.
    // Caddy-compatible JSONL payload: `request`/`resp_headers` blocks + flat fields.
    app.use(async (c, next) => {
        const start = performance.now();
        // `logging.http.body` is opt-in: clone the body BEFORE the handler consumes it.
        const loggingCfg = cfg.server.logging;
        const httpCfg = loggingCfg?.http;
        if (httpCfg?.enabled === false) {
            await next();
            return;
        }
        const maxBodyBytes = httpCfg?.maxBodyBytes ?? loggingCfg?.maxBodyBytes ?? 64 * 1024;
        const captureEnabled = httpCfg?.body ?? httpCfg?.captureBody ?? loggingCfg?.captureBody ?? false;
        const contentType = c.req.header('content-type') ?? '';
        // GET is included by default too: some clients send a body on GET (non-standard but accepted).
        const captureMethods = (httpCfg?.methods ?? httpCfg?.captureMethods ?? DEFAULT_CAPTURE_METHODS)
            .map((method) => method.toUpperCase());
        const hasBodyMethod = captureMethods.includes(c.req.method.toUpperCase());
        const bodyPromise = captureEnabled
            && hasBodyMethod
            && TEXTUAL_BODY.test(contentType) && !contentType.includes('multipart/form-data')
            ? captureBody(c.req.raw.clone(), maxBodyBytes).catch(() => undefined)
            : undefined;
        try {
            await next();
        } finally {
            const duration = performance.now() - start;
            const trace = requestCtxStorage.get<{ id: string }>('trace');
            const conn = c.get('connInfo');
            const token = c.get('token');
            const url = new URL(c.req.raw.url);
            const uri = redactUri(url.pathname + url.search);
            const ip = c.get('clientIp') ?? 'unknown';
            const remoteIp = conn?.remote?.address ?? null;
            const remotePort = conn?.remote?.port ?? null;

            // File-only: the per-request access log would flood the console.
            logger.file(`${c.req.method} ${uri} → ${c.res.status}`, {
                logger: 'http.log.access',
                status: c.res.status,
                duration: Math.round(duration * 10) / 10,
                method: c.req.method,
                uri,
                remote_ip: remoteIp,
                bytes_read: Number(c.req.header('content-length')) || 0,
                size: Number(c.res.headers.get('content-length')) || 0,
                user_id: (token?.decoded as Record<string, unknown> | null)?.['sub'] as string ?? '',
                ip,
                traceId: trace?.id ?? crypto.randomUUID(),
                tenant: requestCtxStorage.get<string>('tenant_id') ?? null,
                ...(bodyPromise ? await bodyPromise.then((body) => body && body.bytes > 0 ? {
                    request_body: body.value,
                    request_body_bytes: body.bytes,
                    request_body_truncated: body.truncated,
                } : {}) : {}),
                request: {
                    headers: collectHeaders(c.req.raw.headers),
                    client_ip: ip,
                    host: c.req.header('host') ?? '',
                    method: c.req.method,
                    remote_ip: remoteIp,
                    remote_port: remotePort,
                    uri,
                },
                resp_headers: collectHeaders(c.res.headers),
            });
        }
    });

    // Reuse the cached connInfo instead of re-querying the socket per middleware
    const cachedGetConnInfo: GetConnInfo = (c) =>
        (c as Context<{ Variables: HonoVariables }>).get('connInfo') ?? safeGetConnInfo(c);

    // `ipRestriction` must see the same resolved address as the rate limiter (#53):
    // behind a proxy, an allow/deny list would otherwise apply to the proxy itself
    const resolvedConnInfo: GetConnInfo = (c) => {
        const info = cachedGetConnInfo(c);
        const ip = (c as any).get('clientIp');
        if (typeof ip !== 'string' || !ip || ip === 'unknown') return info;
        // Drop `addressType`: it described the **socket**, and Hono must infer the type
        // of the resolved address (a v6-mapped socket fronting an IPv4 client would
        // otherwise be compared as IPv6 and every request would be denied)
        const { addressType, ...remote } = info.remote ?? {};
        return { remote: { ...remote, address: ip } };
    };



    app.use(cors(policy));

    // compress
    app.use(compress());

    // ip restriction
    app.use(ipRestriction(resolvedConnInfo, {
        denyList: cfg.server?.ipRestriction?.denyList || [],
        allowList: cfg.server?.ipRestriction?.allowList || [],
    }))

    // Cross-Origin-Resource-Policy — the API keeps `same-origin` by default, but a
    // served file must be embeddable by the app even when it lives on another origin
    // (an `<img>` is a no-cors request: only CORP can block it). Registered before
    // `secureHeaders` so this middleware writes the final value after it.
    const securityCorp = cfg.server.security?.crossOriginResourcePolicy ?? 'same-origin';
    const fileCorp = cfg.server.files?.crossOriginResourcePolicy ?? 'cross-origin';
    app.use(async (c, next) => {
        await next();
        const segments = c.req.path.split('/');
        const isFile = segments[1] === 'api' && segments[3] === 'files';
        c.header('Cross-Origin-Resource-Policy', isFile ? fileCorp : securityCorp);
    });

    // security headers
    app.use(secureHeaders({
        strictTransportSecurity: true,
        xFrameOptions: true,
        xContentTypeOptions: true,
        xXssProtection: true,
        referrerPolicy: true,
        removePoweredBy: true,
        // Hono defaults CORP to `same-origin`; configurable (see `server.security`)
        crossOriginResourcePolicy: securityCorp,
    }))


    // Body limit — 16MB default for normal requests; the upload route gets the
    // per-file allowance (100MB default) plus multipart overhead so a 100MB file
    // is actually uploadable. `server.body.maxSize` raises both.
    const DEFAULT_BODY_BYTES = 16 * 1024 * 1024;
    const DEFAULT_UPLOAD_BYTES = 100 * 1024 * 1024;
    const isUploadPath = (path: string) => /^\/api\/[^/]+\/upload\/[^/]+\/?$/.test(path);
    app.use((c, next) => {
        const configured = cfg.server.body?.maxSize ?? DEFAULT_BODY_BYTES;
        const maxSize = isUploadPath(c.req.path)
            ? Math.max(configured, DEFAULT_UPLOAD_BYTES + 1024 * 1024)
            : configured;
        return bodyLimit({ maxSize })(c, next);
    });

    // ── Health & metrics (#54) ──
    // Liveness only: what a proxy or an orchestrator needs, and nothing a stranger
    // can mine (pid, env, CPU, tenant list…).
    app.get('/health', (c) => c.json({ ok: true }));



    // rate limiting (global)
    if (cfg.server.rateLimit?.enabled !== false) {
        // Redis-backed store when configured (C3), in-memory otherwise
        const store = getRedisRateLimitStore() ?? undefined;

        // Distinct keys so the stricter login limit never shares counters with the global one
        const keyByClientIp = (prefix: string) => (c: Context) =>
            `rn:rl:${prefix}${(c as any).get('clientIp') ?? 'unknown'}`;

        app.use('*', rateLimit({
            windowMs: cfg.server.rateLimit?.windowMs ?? 60_000,
            max: cfg.server.rateLimit?.max ?? 100,
            store,
            keyGenerator: keyByClientIp(''),
        }));

        // stricter limit for login endpoints — the login is a collection action
        app.use(patterns.login, rateLimit({
            windowMs: cfg.server.rateLimit?.login?.windowMs ?? 60_000,
            max: cfg.server.rateLimit?.login?.max ?? 10,
            store,
            keyGenerator: keyByClientIp('login:'),
        }));
    }

    //  async Context Storage
    app.use(async (c, next) => {
        return asyncContextStorage.run(new Map(), async () => {
            const traceId = crypto.randomUUID();
            requestCtxStorage.set('trace', { id: traceId });
            requestCtxStorage.set('internal', false);



            const requestCtx: Record<string, string> = c.req.header();
            // Flaw 1: never log sensitive headers (JWT, cookies)
            delete requestCtx.authorization;
            delete requestCtx.cookie;
            requestCtxStorage.set('meta', {
                request: {
                    ip: c.get('clientIp') ?? 'unknown',
                    user_agent: c.req.header('User-Agent') ?? '',
                    headers: requestCtx,
                    method: c.req.method,
                    path: c.req.path,
                    query: c.req.query(),
                },
                environment: Bun.env.NODE_ENV || process.env.NODE_ENV || 'dev',
                hostname: Bun.env.HOSTNAME || process.env.HOSTNAME || 'localhost',
                platform: Bun.env.PLATFORM || process.env.PLATFORM || 'unknown',
            })
            // #69 — parse the header instead of string-replacing: RFC 7235 makes the
            // scheme case-insensitive and `Bearer` must be at the start (an anchored
            // match also tolerates extra whitespace and rejects `X-Bearer …`).
            const authHeader = c.req.header('Authorization');
            const headerToken = /^Bearer\s+(.+)$/i.exec(authHeader ?? '')?.[1]?.trim();
            // #68 — the cookie is read only when no Authorization header was sent, and
            // only when the app named it (`server.jwt.cookie`): a cookie session is an
            // opt-in, never a default transport.
            const cookieName = cfg.server.jwt?.cookie;
            const bearer = headerToken || (!authHeader && typeof cookieName === 'string' && cookieName ? getCookie(c, cookieName) : undefined);
            if (bearer) {
                const { value, error, expired } = await jwt.verify(bearer);
                const isValid = !error && value != null;

                const tokenData = {
                    value: isValid ? bearer : null,
                    decoded: isValid ? (value as Record<string, unknown>) : null,
                    provided: true,
                    // jwt.verify already flags expiry (expired: true, value: null)
                    expired,
                };

                requestCtxStorage.set('token', tokenData);
                c.set('token', tokenData);
            } else {
                const emptyToken = { value: null, decoded: null, provided: false, expired: false };
                requestCtxStorage.set('token', emptyToken);
                c.set('token', emptyToken);
            }

            // (access log is a dedicated middleware registered earlier — see top of createApp)

            return await next();
        })
    })

    // A token that was **presented** must verify — everywhere (#52). The session
    // endpoints are the exception: `login` is how a client replaces an expired token,
    // and `logout` must work whatever state the token is in. The metrics route is the
    // other one: it carries its **own** token (not a JWT) and verifies it itself, in
    // constant time. The exemption is **explicit** — an allow-list, never an accident
    // of registration order.
    const SESSION_PATH = /\/api\/[^/]+\/collections\/[^/]+\/(?:login|logout)\/?$/;
    const SKIP_JWT_VERIFY = [/^\/health\/?$/, /^\/metrics\/?$/, SESSION_PATH];
    app.use(async (c, next) => {
        const token = (c as any).get('token') as { provided?: boolean; value?: string | null; expired?: boolean } | undefined;
        if (!token?.provided || token.value) return next();
        if (SKIP_JWT_VERIFY.some((pattern) => pattern.test(c.req.path))) return next();
        return c.json({
            message: token.expired ? 'Token expired' : 'Invalid token',
            code: token.expired ? 'TOKEN_EXPIRED' : 'INVALID_TOKEN',
        }, 401);
    });

    // ── Detailed metrics (#54) — a dedicated route, mounted only when a token is
    // configured, after the global limiter (so an anonymous caller cannot hammer it)
    // and after the JWT gate, which skips it by name. A metrics token is not a JWT:
    // it is read here (`x-metrics-token`, `Authorization: Metrics <token>` or
    // `Authorization: Bearer <token>`) and compared in constant time.
    const metricsAuthToken = metricsToken();
    if (metricsAuthToken) {
        app.get('/metrics', (c) => {
            const header = c.req.header('Authorization') ?? '';
            const scheme = /^(?:Bearer|Metrics)\s+(.+)$/i.exec(header);
            const provided = (c.req.header('x-metrics-token') ?? scheme?.[1] ?? '').trim();

            if (!tokenMatches(provided, metricsAuthToken)) {
                c.header('WWW-Authenticate', 'Bearer, Metrics');
                return c.json({ message: 'Unauthorized', code: 'METRICS_UNAUTHORIZED' }, 401);
            }

            return c.json({
                ...getMetrics(),
                sockets: socketStats(),
                replication: replicationMetrics(),
                ip: c.get('clientIp') ?? 'unknown',
            });
        });
    }

    // Tenant-bound tokens (#35) — a JWT carrying a `tenant` claim only opens that
    // tenant's routes. A token **without** the claim is refused on a tenant-scoped
    // path by default (#65): a claim-less token (signed outside the login wrapper,
    // or a legacy one) used to pass the check above untouched and open every
    // tenant. `requireTenantClaim: false` restores the permissive behaviour for a
    // deployment that still has tokens it cannot re-issue.
    app.use(async (c, next) => {
        const token = (c as any).get('token') as { decoded: Record<string, unknown> | null; provided?: boolean } | undefined;
        const claim = token?.decoded?.['tenant'] ?? token?.decoded?.['_tenant_'] ?? token?.decoded?.['tenant_id'];
        // `c.req.param()` is not reliable inside a global middleware — read the path.
        const segments = c.req.path.split('/').filter(Boolean);
        const tenantId = segments[0] === 'api'
            ? segments[1]
            : segments[0] === '_dnax' && segments[1] === 'config'
                ? segments[2]
                : undefined;

        const claimRequired = cfg.server.jwt?.requireTenantClaim !== false;
        // `login` / `logout` stay reachable with whatever token the caller presents —
        // login is how an expired token is replaced (same exemption as the JWT gate).
        const sessionPath = SESSION_PATH.test(c.req.path);
        if (token?.provided && claim === undefined && tenantId !== undefined && claimRequired && !sessionPath) {
            return c.json({ message: 'Tenant claim required', code: 'TENANT_CLAIM_REQUIRED' }, 401);
        }
        if (claim !== undefined && tenantId !== undefined && String(claim) !== tenantId) {
            return c.json({ message: 'Token does not belong to this tenant', code: 'TENANT_MISMATCH' }, 401);
        }

        // After the signature: the app's own check (`server.jwt.onVerify`) and, if it
        // opted in, the revocation records (#66). Neither costs anything by default —
        // no hook, no option → not a single extra query per request. The session paths
        // are skipped: login replaces an expired/revoked token.
        if (token?.decoded && tenantId && !sessionPath) {
            const onVerify = cfg.server.jwt?.onVerify;
            if (onVerify) {
                let allowed: boolean;
                try {
                    allowed = (await onVerify({
                        token: (token as any).value ?? '',
                        decoded: token.decoded,
                        tenant: tenantId,
                        path: c.req.path,
                        method: c.req.method,
                    })) !== false;
                } catch (err: any) {
                    allowed = false;
                    logger.file('warn', 'jwt onVerify threw — request rejected', {
                        tenant: tenantId, error: err?.message ?? String(err),
                    });
                }
                if (!allowed) return c.json({ message: 'Token rejected', code: 'TOKEN_REJECTED' }, 401);
            }

            const revocation = revocationEnabled();
            if (revocation.enabled && await isTokenRevoked(tenantId, token.decoded, revocation.cacheTtlMs)) {
                return c.json({ message: 'Token revoked', code: 'TOKEN_REVOKED' }, 401);
            }
        }

        await next();
    });

    // Global user-defined middlewares — has access to requestCtxStorage, asyncContextStorage, etc.
    for (const mw of getGlobalMiddlewares()) {
        app.use(mw.handler);
    }

    // initialize routes
    initializeRoutes(app);

    // initialize api
    initializeApi(app);

    // initialize the agents API (/api/:tenant_id/agents/:agent/:action)
    initializeAgents(app);

    // initialize MCP (tools served at /api/:tenant_id/mcp)
    initializeMcp(app);


    return app;
}




export {
    createApp,
    // Exported for the tests that pin the proxy-chain resolution (#53)
    resolveClientIp,
}
