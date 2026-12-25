import type { Context } from "hono";
import type { Tenant } from "./tenant";
import type { IPRestrictionRule } from "hono/ip-restriction";
import type { Collection } from "./collection";
import type { Route } from "./route";
import type { Service } from "./service";
import type { Script } from "./scripts";
import type { FileCollection } from "./file";
import type { McpTool, McpResource } from "./mcp";
import type { VarDefinition } from "./vars";
import type { AgentDefinition } from "./agent";
import type { WebSocketHandler } from "./websocket";
import type { TaskConfig } from "./task";
import type { AuditFileConfig } from "../lib/audit";
import type { AuditQuackConfig } from "../lib/auditQuack";
import type { AuditDriver } from "../lib/auditDriver";
export type ServerConfig = {
    debug?: boolean;
    version?: string;
    server: {
        name?: string;
        port: number;
        /** Bun's SO_REUSEPORT — allows multiple processes to bind the same port. Spawn them yourself. */
        reusePort?: boolean;
        /** Number of worker processes when reusePort is on (default: CPU count) */
        workers?: number;
        /** Master supervision port exposing aggregated /health (default: port + 1) */
        metricsPort?: number;
        /**
         * Trust the proxy headers in front of the app (default: `false` — the socket
         * address is the client). `true` = **one** trusted hop; an object sets the hop
         * count and whether Cloudflare's `CF-Connecting-IP` is trusted.
         *
         * `X-Forwarded-For` is read right to left and only the last `hops` entries are
         * trusted: a forged prefix cannot change the client IP, so it cannot mint a new
         * rate-limit bucket nor a new audit IP. `ipRestriction` uses the same address.
         */
        trustProxy?: boolean | { hops?: number; cloudflare?: boolean };
        /**
         * HTTP transport limits.
         */
        /**
         * Data migrations — `{tenant.dir}/migrations/**\/*.migration.ts`.
         *
         * A declarative `fields` covers what a field can express; a migration
         * covers what must be **done to existing documents** (rename a field,
         * backfill a value, repair a batch). Each one runs **once** per tenant —
         * its name is recorded in `_migrations_`.
         */
        migrations?: {
            /**
             * Apply the pending migrations during boot, before the server listens
             * (default: `false` — run `anteros migrate` explicitly instead). A failing
             * migration aborts the boot, like a `beforeBoot` failure.
             */
            auto?: boolean;
            /** Collection holding the applied migrations (default `_migrations_`). */
            collection?: string;
            /** Lock TTL of a migration run, in ms (default 60 000) — one run at a time, even in a cluster. */
            lockTtlMs?: number;
        };
        http?: {
            /**
             * Close a connection that stays inactive for this many **seconds**
             * (default `30`, `0` disables it, max `255`).
             *
             * This is Bun's `idleTimeout`: a stalled client — or a response that can
             * no longer be delivered — is cut after that delay, so a dead connection
             * never keeps a slot busy. It bounds the **connection**, not the handler:
             * a slow query keeps running after its socket is gone. Raise it for a
             * deliberately slow endpoint, not to hide a slow query.
             */
            idleTimeout?: number;
        };
        /**
         * Audit trail defaults for every tenant. A tenant declaring its own
         * `tenant.audit` always wins (even `false`).
         */
        audit?: {
            /**
             * Where the audit trail is written (default: `'default'`) — the storage
             * driver, like `cache.driver`.
             *
             * - `'default'` — the `_audit_` collection; `file` / `quack`, when configured,
             *   are additional copies.
             * - `'file'` — the JSONL file **instead of** `_audit_`.
             * - `'quack'` — the DuckDB table **instead of** `_audit_`.
             *
             * ⚠️ With `'file'` or `'quack'`, `_audit_` is not written:
             * `rest.audit.getActivities()` returns nothing and replication has nothing to
             * copy. A driver selected but not configured falls back to `'default'`.
             */
            driver?: AuditDriver;
            /**
             * How long `_audit_` entries are kept (MongoDB TTL on `ts`).
             * Duration string: `'90d'`, `'24h'`.
             * `false` → explicitly disabled (drops the TTL index if one exists).
             * Omitted → untouched: entries are kept forever.
             */
            retention?: string | false;
            /**
             * Local append-only JSONL copy of the audit trail (one file per day,
             * rotated on size, pruned by age).
             * `true` → defaults, `string` → directory, object → full options.
             * `false` / omitted → disabled.
             */
            file?: AuditFileConfig;
            /**
             * DuckDB mirror of the audit trail, fed from the same choke point as
             * `_audit_` and pruned by age. A `@anteros/duckdb` table (`id / ts / data`)
             * on a **quack server** (`quack:host:port`), or a local `.duckdb` file.
             * `false` / omitted → disabled. `_audit_` stays the primary store.
             */
            quack?: AuditQuackConfig;
            /**
             * Object keys whose value is replaced by `"[redacted]"` in every audit
             * entry (`operation.input`, `operation.result` and `meta`), at any depth,
             * case-insensitively. `false` → disabled.
             *
             * Default: password, passwd, pwd, token, authorization, apikey, api_key,
             * key, secret, cookie, otp, pin.
             */
            redact?: string[] | false;
            /**
             * What an audit entry keeps of the operation's **result**
             * (default: `'summary'`).
             *
             * - `'summary'` (default) → the **generated identifiers** (`_id`,
             *   `insertedIds`) plus the operational counters (`matchedCount`,
             *   `modifiedCount`, `deletedCount`, `nIndexesWas`…). Never a document:
             *   the data lives in the collection (and in its replications).
             * - `'none'`    → the generated identifiers only.
             * - `'full'`    → the raw result, documents included.
             *
             * Reads (`find`, `findOne`, `aggregate`, streams, `watch`) and custom
             * actions/services never store a result, whatever this setting.
             */
            results?: 'none' | 'summary' | 'full';
        };
        /**
         * MCP endpoint (`GET|POST /api/:tenant_id/mcp`).
         */
        mcp?: {
            /**
             * Require a verified, non-expired `Authorization: Bearer` token on every
             * MCP request (default `true`). An invalid or expired token is rejected
             * globally, whatever this says.
             *
             * `false` restores the historical anonymous endpoint — only for a network
             * that already guards the port (a private mesh, a local dev box). Requests
             * made through it carry no identity, so no `api.access` rule can decide.
             */
            auth?: boolean;
            /**
             * Origins a **browser** may call the endpoint from (default: no check). A
             * request carrying an `Origin` absent from this list is refused with
             * `403 ORIGIN_NOT_ALLOWED`; a request without `Origin` (curl, a desktop MCP
             * client) is not a browser and is left to `auth`. `['*']` allows any origin.
             *
             * This is what blunts DNS rebinding — an attacker page whose hostname
             * resolves to the server's address is still another origin.
             */
            allowedOrigins?: string[];
        };
        /**
         * Workflow defaults for every tenant — a tenant declaring its own
         * `tenant.workflows` always wins.
         */
        workflows?: {
            /**
             * How long **finished** workflow runs are kept (MongoDB TTL on
             * `completedAt`). Duration string: `'30d'`, `'90d'`.
             * `false` → explicitly disabled. Omitted → untouched.
             */
            retention?: string | false;
        };
        body?: {
            maxSize?: number;
        };
        /**
         * Boot mode (default: `'full'`).
         *
         * - `'full'` — HTTP API **and** the replication engine.
         * - `'replication-only'` — a process dedicated to the replication engine: no
         *   HTTP API, no websocket handlers, no scripts, no services, no MCP tools,
         *   no middlewares. Loaded: tenant databases, collections, file collections,
         *   variables and lifecycle hooks (`beforeBoot` / `onDestroy`).
         * - `'no-replication'` — a full server that never starts the replication
         *   engine (no change streams, no `_replication_` state).
         * - `'api-only'` — the HTTP API and nothing around it: no replication, no
         *   scripts, no sockets.
         *
         * Flags always win over this setting: `--replication-only`, `--no-replication`,
         * `--api-only`, `--no-scripts`, `--no-sockets`.
         */
        mode?: 'full' | 'replication-only' | 'no-replication' | 'api-only';
        cors?: {
            origin: string | string[] | ((ctx: { origin: string, c: Context }) => string | string[]);
            credentials?: boolean;
            allowHeaders?: string[];
            allowMethods?: string[];
        }
        ipRestriction?: {
            denyList?: IPRestrictionRule[];
            allowList?: IPRestrictionRule[];
        }
        /**
         * Health & metrics exposure (#54). `GET /health` is a public liveness flag;
         * the detailed metrics live on `GET /metrics`, which is mounted **only**
         * when a token is configured.
         */
        metrics?: {
            /**
             * Bearer token (also accepted as `x-metrics-token`) for
             * `GET /metrics` and the cluster supervision `/metrics`. Falls back
             * to `ANTEROS_METRICS_TOKEN`. Unset → the details route answers `404`.
             */
            token?: string;
            /**
             * Interface the cluster supervision server binds (default `'127.0.0.1'`).
             * Set `'0.0.0.0'` only when a token is configured and the port is guarded.
             */
            host?: string;
        }
        /**
         * **OpenTelemetry export** — one span per run, step, model call and tool call,
         * POSTed as OTLP/HTTP JSON. Off unless `endpoint` is set; no prompt or tool
         * content is exported.
         */
        telemetry?: {
            /** OTLP/HTTP traces endpoint, e.g. `http://collector:4318/v1/traces`. */
            endpoint?: string;
            /** Extra headers (collector auth). */
            headers?: Record<string, string>;
            /** `service.name` resource attribute (default `server.name` or `anteros`). */
            serviceName?: string;
            /** Export `thread` / `resource` identifiers as attributes (default `false`). */
            identifiers?: boolean;
        }
        /**
         * The **Socket.IO** path (`/socket.io/`) — served by the Bun engine
         * *before* Hono, so the API middlewares do not run there (#60).
         *
         * The engine path reuses this server's `cors` and `ipRestriction`; what is
         * left is authentication, and it is the app's job: `authorize` is a
         * Socket.IO handshake middleware (`io.use`), called once per connection,
         * before any tenant handler runs.
         */
        sockets?: {
            /**
             * Accept or refuse a handshake. Receives the token the client presented
             * (`auth.token`, `Authorization: Bearer`, or `?token=`), its verified
             * payload (when valid) and the raw handshake data. Return `false` (or
             * throw) and the client gets a `connect_error`.
             *
             * Without it, the transport is **unauthenticated**: the tenant socket
             * handlers receive every connection, and each must authenticate itself.
             */
            authorize?: (ctx: SocketAuthContext) => boolean | Promise<boolean>;
        }
        /**
         * Security headers (Hono `secureHeaders`).
         *
         * `crossOriginResourcePolicy` sets `Cross-Origin-Resource-Policy` on the
         * API responses. The default (`'same-origin'`) blocks another origin (a
         * front served from a different host) from embedding them — an `<img
         * src="https://api…">` then fails with `corp-not-same-origin`.
         * Set `'cross-origin'` to allow embedding, or keep the default for an
         * API only consumed by same-origin scripts.
         */
        security?: {
            crossOriginResourcePolicy?: 'same-origin' | 'same-site' | 'cross-origin';
        }
        /**
         * File serving (`GET /api/:tenant_id/files/:collection/:filename`).
         */
        files?: {
            /**
             * `Cross-Origin-Resource-Policy` on file responses (default:
             * `'cross-origin'` — files are meant to be embedded by the app,
             * possibly served from another origin). Set `'same-origin'` to
             * forbid cross-origin embedding (tightest), or `'same-site'`.
             */
            crossOriginResourcePolicy?: 'same-origin' | 'same-site' | 'cross-origin';
        }
        jwt?: {
            secret?: string;
            expiresIn?: string;
            /**
             * Expected `iss` — verified on every token when set, and **signed by
             * default**, so a token the framework issues is one it verifies.
             */
            issuer?: string;
            /** Expected `aud` — same contract as `issuer` (a string or a list). */
            audience?: string | string[];
            /**
             * Require a **tenant claim** on every tenant-scoped path (default `true`).
             *
             * Tokens issued by the login action always carry `tenant` (the claim is
             * injected by the framework). A valid token **without** the claim is refused
             * with `401 TENANT_CLAIM_REQUIRED` — that covers a token signed outside the
             * login wrapper (`jwt.sign` in a script/service) and a legacy token. Set it
             * to `false` only when a client you cannot re-login still presents one.
             */
            requireTenantClaim?: boolean;
            /**
             * Honour the revocation records at request time (#66) — a token recorded in
             * `_revoked_` (`logout`, `jwt.revoke`, `api.tokens.revoke*`) answers
             * `401 TOKEN_REVOKED`. **Off by default**: each authenticated request then
             * costs one keyed lookup, so it is the app's call — enable it here, or plug
             * your own check with `onVerify`.
             *
             * `{ cacheTtlMs }` caches a **"not revoked"** answer for that many ms (a
             * revoked answer is never cached as valid). A revoked token can therefore
             * stay usable for up to `cacheTtlMs` — default `0` (check every request).
             */
            revocation?: boolean | { enabled?: boolean; cacheTtlMs?: number };
            /**
             * Called **after** the token verified, on a tenant-scoped path (not
             * `login` / `logout`). Return `false` (or throw) to reject the request with
             * `401 TOKEN_REJECTED` — your own revocation store, a deny-list in Redis, a
             * session table, a device check… Unset → nothing is called.
             */
            onVerify?: (ctx: TokenVerifyContext) => boolean | Promise<boolean>;
            /**
             * Name of the cookie that carries the JWT when the request has **no**
             * `Authorization` header (#68) — e.g. `'auth_token'` to make
             * `cookies.set('auth_token', token)` from `onLogin` a real session cookie.
             *
             * **None by default**: the cookie is never read. The header always wins when
             * both are present. A cookie session is an app choice — pair it with
             * `sameSite: 'strict'` (the framework's default is `'lax'`) to keep CSRF out.
             */
            cookie?: string | false;
        }
        rateLimit?: {
            enabled?: boolean;
            windowMs?: number;
            max?: number;
            /** Redis store override: unset = auto (Redis when `redis` block or REDIS_* env vars are present), false = force in-memory, true = force Redis */
            useRedis?: boolean;
            /** Redis connection used when useRedis is true (env fallbacks: REDIS_URL / REDIS_HOST / REDIS_PORT / REDIS_PASSWORD) */
            redis?: {
                /** redis:// connection string (takes precedence over host/port/password) */
                url?: string;
                host?: string;
                port?: number;
                password?: string;
            };
            /** Stricter limits for login endpoints */
            login?: {
                windowMs?: number;
                max?: number;
                /**
                 * Per-account lockout after repeated failed logins (#67) — complements the
                 * per-IP limiter above: a distributed attack (many IPs, one account) hits a
                 * counter keyed by (tenant, collection, identifier) instead of the IP.
                 *
                 * `maxAttempts` failures inside `windowMs` → the account answers
                 * `429 LOGIN_LOCKED` with `Retry-After` for `lockoutMs` (doubled on each
                 * consecutive lock, capped at 24 h) until a login succeeds. `false` turns it
                 * off; it is on by default and disabled with `rateLimit.enabled: false`.
                 */
                lockout?: boolean | {
                    /** Failed attempts before the lock (default: 5) */
                    maxAttempts?: number;
                    /** Window in which failures are counted (default: 15 min) */
                    windowMs?: number;
                    /** Base lockout duration (default: 15 min) — doubles per consecutive lock, max 24 h */
                    lockoutMs?: number;
                    /** Payload field holding the account identifier (default: auto — email, username, phone…) */
                    identifierField?: string;
                };
            };
        };
        logging?: {
            /** Minimum level emitted (default: 'info') */
            level?: 'debug' | 'info' | 'warn' | 'error';
            /** Also write to the console (default: true) */
            console?: boolean;
            /** File logging: true → <dir>/app.log, string → custom path, false → disabled (default: true) */
            file?: boolean | string;
            /** Directory used when `file` is true (default: '.logs') */
            dir?: string;
            /** Rotation trigger (default: 'size'): size | hourly | daily | weekly | monthly | yearly */
            rotate?: 'size' | 'hourly' | 'daily' | 'weekly' | 'monthly' | 'yearly';
            /** Rotate when the log file exceeds this size in bytes — `rotate: 'size'` only (default: 10MB) */
            maxSize?: number;
            /** Keep this many rotated files (default: 5) */
            maxFiles?: number;
            /** Log database operations slower than this many ms (default: 200) */
            slowQueryMs?: number;
            /** HTTP access-log options (everything about requests) */
            http?: {
                /** Write the per-request access log (default: true) */
                enabled?: boolean;
                /** Capture raw request bodies in the access log (default: false) — may contain secrets, file only */
                body?: boolean;
                /** HTTP methods whose body is captured (default: GET, POST, PUT, PATCH, DELETE); [] disables it */
                methods?: string[];
                /** Max bytes captured per request body (default: 65536); beyond is truncated */
                maxBodyBytes?: number;
                /** @deprecated Use `logging.http.body`. */
                captureBody?: boolean;
                /** @deprecated Use `logging.http.methods`. */
                captureMethods?: string[];
            };
            /** @deprecated Use `logging.http.captureBody`. */
            captureBody?: boolean;
            /** @deprecated Use `logging.http.maxBodyBytes`. */
            maxBodyBytes?: number;
        };
        /** DB query caching (find + useCache) — driver + defaults for the query cache */
        cache?: {
            enabled?: boolean;
            /** Driver: 'memory' (default), 'filesystem' (.cache/ folder), 'redis' */
            driver?: 'memory' | 'filesystem' | 'redis';
            /** Filesystem driver directory (default: ./.cache) */
            directory?: string;
            /** Redis connection (driver: 'redis') */
            redis?: {
                url?: string;
                host?: string;
                port?: number;
                password?: string;
            };
            /** Filesystem prune interval (default: '1h') */
            pruneInterval?: string;
            /** Default TTL for cached queries — human string ('5m') or ms (default: '5m') */
            ttl?: string | number;
            /** Max `_id` tags per cached entry — large results are tagged up to this count (default: 50000; each tag costs ~0.18µs per cache hit) */
            maxTags?: number;
        };
        /** Encryption keys — defaults used by utils.crypt.useSymCrypt() / utils.crypt.useAsymCrypt() */
        encryption?: {
            /** REQUIRED — encryption mode: 'symmetric' (AES-256-GCM) or 'asymmetric' (RSA-OAEP envelope) */
            mode: 'symmetric' | 'asymmetric';
            /** Symmetric AES-256-GCM secret (useSymCrypt) — required when mode is 'symmetric'. Falls back to env APP_SECRET */
            secret?: string;
            /** Version of the active secret — written into new ciphertexts (default: 1) */
            version?: number;
            /** Older secrets for decrypt-only — key rotation, e.g. { 1: 'v1-secret' } */
            previousSecrets?: Record<number, string>;
            /** Default AAD context — bound to every ciphertext when no explicit AAD is passed. Must stay stable (changing it makes old data undecryptable) */
            aad?: string;
            /** Asymmetric RSA-OAEP private key JWK for decryption (useAsymCrypt) — required when mode is 'asymmetric'. Object or JSON string */
            privateKey?: JsonWebKey | string;
        };
    }
    tenants: Tenant[];
}

/**
 * Handshake data a `server.sockets.authorize` hook receives (#60).
 *
 * The token is what the client presented — `auth.token` (the Socket.IO payload),
 * an `Authorization: Bearer` header, or `?token=`. `decoded` is the verified
 * payload when it is valid, `null` otherwise; `expired` tells the two apart.
 */
export type SocketAuthContext = {
    /** Socket id, as Socket.IO assigns it. */
    id: string;
    token: string | null;
    decoded: Record<string, unknown> | null;
    expired: boolean;
    /** The `auth` payload sent by the client (`io(url, { auth: { token } })`). */
    auth: Record<string, any>;
    headers: Record<string, string | string[] | undefined>;
    query: Record<string, any>;
    /** The address of the handshake, as the engine sees it. */
    address: string | null;
};

/**
 * Context of `server.jwt.onVerify` — called after the token verified, on a
 * tenant-scoped path (`login` / `logout` excluded). Return `false` (or throw) to
 * reject the request: `401 TOKEN_REJECTED`.
 */
export type TokenVerifyContext = {
    /** Raw token, as it was presented (`Authorization: Bearer …`). */
    token: string;
    /** Verified claims (`sub`, `jti`, `exp`, `iat`, `tenant`, …). */
    decoded: Record<string, unknown>;
    /** Tenant of the URL — what `tenantId` is for this request. */
    tenant: string;
    /** Request path (`/api/:tenant/...`). */
    path: string;
    /** HTTP method. */
    method: string;
};

export type Config = ServerConfig & {
    version?: string;
    collections?: Collection[]
    routes?: Route[]
    services?: Service[]
    scripts?: Script[]
    fileCollections?: FileCollection[]
    mcpTools?: McpTool[]
    mcpResources?: McpResource[]
    vars?: VarDefinition[]
    agents?: AgentDefinition[]
    /** Tasks declared by `syncTasks()` — the loader publishes them here. */
    tasks?: TaskConfig[]
    /** Socket handlers declared by `syncSockets()` — the loader publishes them here. */
    sockets?: WebSocketHandler[]
    /** Mongo collections used as agent memory — published by `syncAgents()` (see the Memory page). */
    agentMemories?: Array<{ _tenant_: string; collection: string }>
}
