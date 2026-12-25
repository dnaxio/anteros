
import { createApp, collectHeaders } from './hono'
import { saveJwtSecret } from './envFile'
import { resolveHttpIdleTimeout } from './http'
import { parseBootFlags, resolveCapabilities, conflictingBootFlags, offCapabilities, capabilitiesLabel, FULL_CAPABILITIES } from './flags'
import type { BootCapabilities } from './flags'
import type { ServerConfig } from '../types/config'
import pkg from '../package.json';
import boxen from 'boxen';
import "@colors/colors";
import { cfg, formatConfig } from './config' // import the config
import { syncTenants } from '../database/tenant'
import { syncCollections } from '../database/collection'
import { syncFileCollections } from '../database/file'
import { syncVars } from '../database/vars'
import { syncMigrations, runBootMigrations } from '../lib/migrations'
import { parseMigrateRequest, runMigrateCli } from '../lib/migrateCli'
import { startReplication, stopReplication } from '../database/replication'
import { stopAuditQuack } from '../lib/auditQuack'
import { loadLifecycles, runBeforeBoot, runAfterBoot, runOnDestroy } from '../lib/lifecycle'
import { workflowStats } from '../lib/workflow'

import { loadRoutes } from '../lib/routes'
import { runScripts } from '../lib/scripts'
import { io, websocket } from './io'
import { createSocketApp, registerSocketAuth } from './socketGuard'
import { loadServices } from '../lib/services'
import { syncSockets, stopSockets } from '../lib/sockets'
import { syncWorkflows } from '../lib/workflow'
import { syncMcpTools } from '../lib/mcp'
import { syncAgents, agentsStats } from '../lib/agents'
import { syncTasks, startTasks, stopTasks } from '../lib/task'
import { loadTenantsMiddlewares } from '../lib/middleware'
import crypto from 'node:crypto';
import os from 'node:os';
import { registerMetrics, getMetrics, trackRequest } from './metrics';
import { startMaster, aggregateMetrics } from './cluster';
import tcpPortUsed from 'tcp-port-used';
import { logger } from '../utils/logger';
import { metricsToken, tokenMatches } from './metricsAuth';
import { flushTelemetry } from '../lib/telemetry';

type BootAppOptions = ServerConfig & {

}

/** `YYYY-MM-DD HH:mm:ss` in **local** time — what the banner shows, from `Date` alone. */
function stamp(date = new Date()): string {
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} `
        + `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

/**
 * Console banner — name / PID / role, env, reusePort, cache, replication.
 * `url` is omitted in replication-only mode (nothing is listening).
 */
function renderBanner(opts: {
    name: string;
    role: string;
    env: string;
    reusePort: boolean;
    url?: string;
    caps?: BootCapabilities;
}): string {
    const { name, role, env, reusePort, url } = opts;
    const caps = opts.caps ?? FULL_CAPABILITIES;
    const off = offCapabilities(caps);

    let box = '';
    box += `${name}`.gray.underline + ` (PID: ${process.pid}) — ${role}\n\n`
    box += `Env: ${env || 'dev'}`.green.bold + '\n'
    box += `reusePort: ${reusePort ? 'On'.green.bold : 'Off'.red.bold}\n`.gray.bold

    // DB query cache status (server.cache) — driver: memory | filesystem | redis
    const cacheCfg = cfg.server.cache;
    // any: @colors/colors types chained styles (.red.bold) as Color functions
    let cacheInfo: any = 'Off'.red.bold;
    if (cacheCfg?.enabled) {
        const driver = cacheCfg.driver ?? 'memory';
        const detail = driver === 'filesystem'
            ? ` ${cacheCfg.directory ?? './.cache'}`
            : driver === 'redis'
                ? ` ${cacheCfg.redis?.host ?? 'localhost'}${cacheCfg.redis?.port ? `:${cacheCfg.redis.port}` : ''}`
                : '';
        cacheInfo = `On`.green.bold + ` (${driver}${detail})`;
    }
    box += `Cache: ${cacheInfo}`.gray.bold + '\n'

    // Replication status — tenants with active replication + their destinations
    const replTenants = (cfg.tenants ?? []).filter(
        (t) => t.replication?.enabled !== false && (t.replication?.destinations?.length ?? 0) > 0,
    );
    let replicationInfo: any = 'Off'.red.bold;
    if (!caps.replication) {
        // The engine is never started, whatever the tenants declare
        replicationInfo = 'Off'.red.bold + ` (${capabilitiesLabel(caps)})`.gray;
    } else if (replTenants.length) {
        const parts = replTenants.map((t) => {
            const dests = (t.replication?.destinations ?? []).map((d) => d.id).join(', ');
            return `${t.id} → ${dests}`;
        });
        replicationInfo = `On`.green.bold + ` (${parts.join('; ')})`;
    }
    box += `Replication: ${replicationInfo}`.gray.bold + '\n'

    // Workflows loaded from `{tenant.dir}/workflows/**/*.workflow.ts`
    const wf = workflowStats();
    box += `Workflows: ${wf.total ? `${wf.total}`.green.bold + ` (${wf.tenants.join(', ')})`.gray : 'none'.gray}\n`.gray.bold

    // Agents loaded from `{tenant.dir}/agents/**/*.agent.ts`
    const ag = agentsStats();
    box += `Agents: ${ag.total ? `${ag.total}`.green.bold + ` (${ag.tenants.join(', ')})`.gray : 'none'.gray}\n`.gray.bold

    // Only shown when something is disabled — the default banner stays compact
    if (off.length) {
        box += `Mode: ${capabilitiesLabel(caps)}`.gray.bold + ` (${off.join(', ')} off)`.yellow + '\n';
    }

    box += url ? `Url: ${url}`.gray.bold : `Url: none — no API`.yellow.bold;
    box += '\n\n';
    box += `Last boot: 🔄 ${stamp()}`.gray;

    return boxen(box, {
        title: ` @anteros/core ${pkg.version}`,
        padding: 1,
        float: 'left',
        borderColor: 'gray',
        titleAlignment: 'center',
        borderStyle: 'double',
        textAlignment: 'left',
        dimBorder: true
    })
}
async function bootApp(options: BootAppOptions = {} as BootAppOptions) {

    try {

        // Load required resources
        //******************************* */
        options = formatConfig(options);

        // Boot capabilities — `--replication-only`, `--no-replication`, `--api-only`,
        // `--no-scripts`, `--no-sockets` (CLI, wins) on top of `server.mode`.
        const bootFlags = parseBootFlags();
        const caps = resolveCapabilities(bootFlags, cfg.server?.mode);
        cfg.server.mode = capabilitiesLabel(caps);
        if (conflictingBootFlags(bootFlags)) {
            console.log('⚠ --replication-only conflicts with --no-replication/--api-only — running replication-only'.yellow);
        }

        // Logging: configure from cfg.server.logging (console + file, e.g. logs/app.log)
        logger.configure(cfg.server.logging);
        // File-only: the boxen banner already shows name / PID / URL / env on the console
        logger.file('Starting Anteros server', {
            name: cfg.server.name ?? process.env.APP_NAME ?? 'SERVER',
            port: cfg.server.port ?? 4000,
            env: process.env.NODE_ENV || Bun.env.NODE_ENV || 'dev',
            tenants: cfg.tenants?.map((t) => t.id),
        });
        await syncTenants(); // sync tenants and connect to database
        await syncCollections(); // sync collections and create collections on database
        await syncFileCollections(); // sync file collections
        await syncVars(); // load define.Vars + seed default variables (`_vars_` replication filters on them)

        // Migrations CLI — `bun index.ts --migrate` (or --migrate-status / --migrate-rollback):
        // apply them against the configured tenants, then exit **before** the API starts.
        const migrateRequest = parseMigrateRequest();
        if (migrateRequest) {
            await syncMigrations();
            const code = await runMigrateCli(migrateRequest);
            process.exit(code);
        }

        // Loaders only needed when an API is served — skipped when the API is off
        if (caps.api) {
            await loadServices(); // load services
            if (caps.sockets) await syncSockets(); // load websocket handlers (sockets/**/*.ws.ts)
            await syncWorkflows();
            await syncMcpTools(); // load MCP tools per tenant (mcp/**/*.tool.ts)
            await syncAgents(); // load agents per tenant (agents/**/*.agent.ts)
            await syncTasks(); // load scheduled tasks per tenant (tasks/**/*.task.ts)
            await loadTenantsMiddlewares();
            await loadRoutes(); // load routes
        }

        await syncMigrations(); // load {tenant.dir}/migrations/**/*.migration.ts
        await runBootMigrations(); // server.migrations.auto → apply pending; else warn — fail-fast

        await loadLifecycles(); // load {tenant.dir}/lifecycle.ts
        await runBeforeBoot(); // blocking lifecycle hooks (seeding, cleanup…) — fail-fast
        if (caps.replication) {
            await startReplication(); // connect replication destinations and schedule
        } else {
            logger.file('Replication engine disabled', { serverMode: cfg.server.mode });
        }

        // Scheduled tasks: arm `Bun.cron` for every enabled row (after beforeBoot,
        // so a hook may have seeded/disabled a row itself). A worker arms them too:
        // the `_tasks_` lock makes a fire run once across the whole cluster.
        if (caps.api) await startTasks();
        //******************************* */

        // Uncaught errors → log file (MongoDB-style), then exit
        process.on('uncaughtException', (err) => {
            logger.error('Uncaught exception', { message: err?.message, stack: err?.stack });
            process.exit(1);
        });
        process.on('unhandledRejection', (reason: any) => {
            logger.error('Unhandled rejection', { message: reason?.message ?? String(reason), stack: reason?.stack });
        });

        // ── NO API: replication-only process ──
        if (!caps.api) {
            const NAME = cfg.server.name || process.env.APP_NAME || 'SERVER';
            const env: string = process.env.NODE_ENV || Bun.env.NODE_ENV || 'dev';

            // Nothing else keeps the event loop alive — replication timers are unref'd
            const keepAlive = setInterval(() => { }, 60 * 60 * 1000);

            const shutdownReplicationOnly = async (signal: string) => {
                console.log(`\n${signal} received — stopping replication…`.gray);
                clearInterval(keepAlive);
                try { await stopSockets(); } catch {}
                try { await stopTasks(); } catch {}
                try { await runOnDestroy(signal as 'SIGINT' | 'SIGTERM'); } catch {}
                try { await stopReplication(); } catch {}
                try { await stopAuditQuack(); } catch {}
                for (const tenant of cfg.tenants ?? []) {
                    try { tenant.database?.client?.close(); } catch {}
                }
                try { await flushTelemetry(); } catch {}
                try { await logger.flush(); } catch {}
                process.exit(0);
            };
            process.once('SIGINT', () => shutdownReplicationOnly('SIGINT'));
            process.once('SIGTERM', () => shutdownReplicationOnly('SIGTERM'));

            console.log(renderBanner({
                name: NAME,
                role: 'replication-only',
                env,
                reusePort: false,
                caps,
            }));

            logger.file('Replication-only process started', {
                name: NAME,
                pid: process.pid,
                role: 'replication-only',
                env,
                tenants: cfg.tenants?.map((t) => t.id),
                logFile: logger.filePath || undefined,
            });

            return null;
        }


        // JWT_SECRET check: auto-generate if missing and auth is enabled
        const hasAuth = cfg.collections?.some((c: any) => c.api?.auth?.enabled);
        let jwtSecret = cfg.server.jwt?.secret || Bun.env.JWT_SECRET;
        if (hasAuth && !jwtSecret) {
            // CSPRNG: crypto.randomBytes (not Math.random — predictable)
            jwtSecret = crypto.randomBytes(48).toString('base64url');
            let written = false;
            // Owner-only (0600): a world-readable .env hands the signing key away
            try { written = await saveJwtSecret(jwtSecret, '.env'); } catch { written = false; }
            Bun.env.JWT_SECRET = jwtSecret;
            if (written) console.log('🔐 JWT_SECRET auto-generated and saved to .env (0600)'.gray);
            else console.log('⚠ JWT_SECRET auto-generated (in-memory only, could not write .env)'.yellow);
        }
        // A short HMAC key weakens every signature — say it once, at boot
        const jwtKeyInUse = cfg.server.jwt?.secret || Bun.env.JWT_SECRET;
        if (hasAuth && jwtKeyInUse && jwtKeyInUse.length < 32) {
            console.log('⚠ JWT_SECRET is shorter than 32 characters — use a long random secret (HMAC-SHA256 key)'.yellow);
        }

        const PORT = (cfg.server.port || 4000);
        const NAME = cfg.server.name || process.env.APP_NAME || 'SERVER';
        // Explicit, configurable connection timeout (`0` disables it)
        const HTTP_IDLE_TIMEOUT = resolveHttpIdleTimeout(cfg.server.http);
        // Widened to `string`: TS narrows `process.env.NODE_ENV` to a literal union
        // ('development' | 'production' | 'test') and drops the 'dev' fallback branch.
        const env: string = process.env.NODE_ENV || Bun.env.NODE_ENV || 'dev';
        // Bun's SO_REUSEPORT: multiple processes can bind the same port (spawn them yourself)
        const reusePort = cfg.server.reusePort ?? false;
        const isWorker = process.env.BUN_WORKER !== undefined;

        // ── MASTER (cluster): spawn workers, aggregate metrics, supervise ──
        if (reusePort && !isWorker) {
            const workersCount = cfg.server.workers ?? os.availableParallelism();
            console.log(`[cluster] Master ${process.pid} spawning ${workersCount} workers…`.gray.bold);

            const master = startMaster({
                workers: workersCount,
                argv: [process.execPath, ...process.argv.slice(1)],
                env: { ...(process.env as Record<string, string>) },
            });

            // Supervision port: aggregated /health (master does NOT serve the main port).
            // Loopback by default (#54); a token, when configured, is required.
            const metricsPort = cfg.server.metricsPort ?? PORT + 1;
            const metricsHost = cfg.server.metrics?.host ?? '127.0.0.1';
            const supervisionToken = metricsToken();
            const metricsServer = Bun.serve({
                port: metricsPort,
                hostname: metricsHost,
                idleTimeout: HTTP_IDLE_TIMEOUT,
                fetch: (req) => {
                    const path = new URL(req.url).pathname;

                    // Liveness — what a supervisor needs, and nothing else
                    if (path === '/health') return Response.json({ ok: true });

                    // Detailed, aggregated metrics (#54) — token-protected when configured
                    if (path === '/metrics') {
                        if (supervisionToken) {
                            const provided = (
                                req.headers.get('x-metrics-token')
                                ?? req.headers.get('authorization')?.replace(/^Bearer\s+/i, '')
                                ?? ''
                            ).trim();
                            if (!tokenMatches(provided, supervisionToken)) {
                                return Response.json(
                                    { message: 'Unauthorized', code: 'METRICS_UNAUTHORIZED' },
                                    { status: 401 },
                                );
                            }
                        }
                        return Response.json({
                            status: 'ok',
                            master: { pid: process.pid },
                            ...aggregateMetrics(master.metrics()),
                        });
                    }
                    return new Response('Not found', { status: 404 });
                },
            });

            console.log(`[cluster] Aggregated /metrics → http://${metricsHost}:${metricsPort}/metrics`.gray);

            // Master owns the boot: run the tenant lifecycles once here (workers skip).
            await runAfterBoot(metricsServer, io);

            // Graceful shutdown: stop workers + metrics server so a restart
            // (e.g. bun --watch) never leaves the port occupied
            const shutdownCluster = async (signal: string) => {
                console.log(`\n${signal} received — shutting down workers…`.gray);
                try { master.shutdown(); } catch {}
                try { metricsServer.stop(true); } catch {}
                try { await stopSockets(); } catch {}
                try { await stopTasks(); } catch {}
                try { await runOnDestroy(signal as 'SIGINT' | 'SIGTERM'); } catch {}
                try { await stopReplication(); } catch {}
                try { await stopAuditQuack(); } catch {}
                for (const tenant of cfg.tenants ?? []) {
                    try { tenant.database?.client?.close(); } catch {}
                }
                try { await flushTelemetry(); } catch {}
                try { await logger.flush(); } catch {}
                process.exit(0);
            };
            process.once('SIGINT', () => shutdownCluster('SIGINT'));
            process.once('SIGTERM', () => shutdownCluster('SIGTERM'));

            // Keep the master alive
            return { master, metricsServer } as any;
        }

        // Detect zombie: check if port is already in use when NOT sharing the port.
        // tcp-port-used probes with a real TCP connection — only a listening server
        // counts (a connected client never triggers a false positive) and it works
        // on any platform (no lsof dependency). Grace period: after a restart the
        // previous process may still be releasing the port (Mongo / Socket.IO
        // shutdown) — wait before declaring a zombie.
        if (!reusePort && env === 'dev') {
            if (await tcpPortUsed.check(PORT)) {
                console.log(`⏳ Port ${PORT} is still held, waiting for the previous process to release it (~2.5s)…`.gray);
            }
            try {
                // ~2.5s grace (5 × 500ms); rejects if the port stays occupied
                await tcpPortUsed.waitUntilFree(PORT, 500, 2500);
            } catch {
                console.error(`\n⚠ Port ${PORT} is already in use. Possible zombie server.\n  → Kill it: lsof -ti :${PORT} | xargs kill -9\n`.red.bold);
                process.exit(1);
            }
        }


        const app = createApp();

        // Socket.IO: the engine path is guarded like the API — CORS, IP and
        // security headers (#60); `authorize` is the optional handshake hook
        const socketApp = caps.sockets ? createSocketApp() : null;
        if (caps.sockets) registerSocketAuth();

        const server = Bun.serve({
            port: PORT,
            reusePort: reusePort || isWorker,
            idleTimeout: HTTP_IDLE_TIMEOUT,
            fetch: (req, server) => {
                const url = new URL(req.url);

                // Track every request for the built-in metrics (zero dependency)
                const respond = (p: Response | Promise<Response>) =>
                    Promise.resolve(p).then((res) => {
                        trackRequest(req, res);
                        return res;
                    });

                if (caps.sockets && url.pathname === "/socket.io/") {
                    const start = performance.now();
                    return respond(socketApp!.fetch(req, server)).then((res) => {
                        // Access log for the Socket.IO upgrade path (handled outside Hono) —
                        // same Caddy-compatible structure as the API access log
                        const remote: any = (server as any).requestIP?.(req);
                        const remoteIp = remote?.address ?? null;
                        const remotePort = remote?.port ?? null;
                        // File-only: same as the API access log, no console noise.
                        logger.file(`${req.method} ${url.pathname}${url.search} → ${res.status}`, {
                            logger: 'http.log.access',
                            status: res.status,
                            duration: Math.round((performance.now() - start) * 10) / 10,
                            method: req.method,
                            uri: url.pathname + url.search,
                            remote_ip: remoteIp,
                            bytes_read: Number(req.headers.get('content-length')) || 0,
                            size: Number(res.headers.get('content-length')) || 0,
                            user_id: '',
                            ip: remoteIp ?? 'unknown',
                            traceId: null,
                            tenant: null,
                            request: {
                                headers: collectHeaders(req.headers),
                                client_ip: remoteIp ?? 'unknown',
                                host: req.headers.get('host') ?? '',
                                method: req.method,
                                remote_ip: remoteIp,
                                remote_port: remotePort,
                                uri: url.pathname + url.search,
                            },
                            resp_headers: collectHeaders(res.headers),
                        });
                        return res;
                    });
                }
                return respond(app.fetch(req, server));
            },
            // Sockets are disabled by not serving `/socket.io/` (below): without an
            // explicit `server.upgrade()` call no client can ever open a websocket.
            websocket: websocket,
            maxRequestBodySize: Math.max(cfg.server.body?.maxSize ?? 16 * 1024 * 1024, 101 * 1024 * 1024), // 16MB normal, 100MB+overhead uploads
        })

        // Register server for built-in metrics (GET /health)
        registerMetrics(server);

        // The server is listening — run the tenant lifecycles (standalone only).
        if (!isWorker) await runAfterBoot(server, io);

        // Graceful shutdown: release the port & DB connections so restarts
        // (e.g. bun --watch) never hit a zombie / EADDRINUSE
        const shutdownServer = async (signal: string) => {
            console.log(`\n${signal} received — shutting down…`.gray);
            try { server.stop(true); } catch {}
            try { await stopSockets(); } catch {}
            try { await stopTasks(); } catch {}
            try { await runOnDestroy(signal as 'SIGINT' | 'SIGTERM'); } catch {}
            try { await stopReplication(); } catch {}
            try { await stopAuditQuack(); } catch {}
            for (const tenant of cfg.tenants ?? []) {
                try { tenant.database?.client?.close(); } catch {}
            }
            try { await flushTelemetry(); } catch {}
            try { await logger.flush(); } catch {}
            process.exit(0);
        };
        process.once('SIGINT', () => shutdownServer('SIGINT'));
        process.once('SIGTERM', () => shutdownServer('SIGTERM'));

        // ── WORKER (cluster): report metrics to the master via IPC ──
        if (isWorker && typeof process.send === 'function') {
            setInterval(() => {
                try {
                    process.send!({
                        type: 'metrics',
                        pid: process.pid,
                        metrics: getMetrics(),
                    });
                } catch {}
            }, 5000);
        }

        const role = isWorker ? 'worker' : (reusePort ? 'master' : 'standalone');

        console.log(renderBanner({
            name: NAME,
            role,
            env,
            reusePort: reusePort || isWorker,
            url: `http://localhost:${PORT}`,
            caps,
        }))


        // After boot and App ready.
        if (caps.scripts) {
            setTimeout(() => {
                runScripts().catch(); // run scripts

            }, 150);
        }

        // Boot event — recorded in the log file only (the console banner already
        // shows name / PID / role / URL, so this line would be redundant on screen)
        logger.file('Server started', {
            name: NAME,
            pid: process.pid,
            role,
            url: `http://localhost:${PORT}`,
            env: env || 'dev',
            logFile: logger.filePath || undefined,
        });

        return server;
    } catch (err: any) {
        logger.error('Failed to boot server', cfg.debug ? { error: err, message: err?.message } : { message: err?.message });
        console.error('Failed to boot server', cfg.debug ? err : err?.message);
        process.exit(1);
    }
}

export {
    bootApp
}
