import type { Db } from "mongodb";
import { cfg } from "../server/config";
import { logger } from "../utils/logger";

/**
 * Token revocation (#66) — the only way to make a JWT stop working **before** its
 * `exp`.
 *
 * A stateless JWT cannot be revoked: the server keeps no record of who holds it, so
 * a token presented at `logout` — or a stolen one — stayed valid until expiry
 * (7 days by default). The revocation is a record in the tenant's `_revoked_`
 * collection, read by the token middleware on every request:
 *
 * - `{ _id: "jti:<jti>", … }` — **one token**, by its `jti`. A TTL index on `exp`
 *   drops the row when the token itself would have expired (nothing to remember
 *   forever);
 * - `{ _id: "sub:<sub>", before: <epoch seconds>, … }` — **every token of a
 *   subject** (`sub` claim) issued with `iat <= before` is refused: "log out
 *   everywhere", "password changed".
 *
 * A revoked token answers `401 TOKEN_REVOKED`.
 */

export const REVOKED_COLLECTION = "_revoked_";

export type RevocationResult = { revoked: boolean; jti?: string };

const jtiId = (jti: string) => `jti:${jti}`;
const subId = (sub: string) => `sub:${sub}`;

/** Tenants whose `_revoked_` TTL index was already ensured (one try per process). */
const ensured = new Set<string>();

function tenantDb(tenantId: string): Db | null {
    return cfg.tenants?.find((t) => t.id === tenantId)?.database?.db ?? null;
}

/** TTL index: a `jti` row disappears when the token it revokes expires. Best-effort. */
async function ensureTtlIndex(db: Db, tenantId: string): Promise<void> {
    if (ensured.has(tenantId)) return;
    try {
        await db.collection(REVOKED_COLLECTION).createIndex(
            { exp: 1 },
            { name: "exp_1_ttl", expireAfterSeconds: 0, background: true },
        );
        ensured.add(tenantId);
    } catch (err: any) {
        // never fatal: the row stays (the token is still refused), the index is retried
        logger.file("warn", "revocation: failed to ensure the TTL index", { tenant: tenantId, error: err?.message });
    }
}

/**
 * Revoke **one token** — the verified claims (`decoded`) give the `jti` and the
 * expiry. Returns `{ revoked: false }` when the token carries no `jti` (a token
 * signed before revocation existed — `revokeAllForSubject` still covers it).
 */
export async function revokeToken(
    tenantId: string,
    decoded: Record<string, any> | null | undefined,
): Promise<RevocationResult> {
    const jti = typeof decoded?.jti === "string" && decoded.jti ? decoded.jti : undefined;
    if (!jti) return { revoked: false };

    const db = tenantDb(tenantId);
    if (!db) return { revoked: false };

    const expSeconds = typeof decoded?.exp === "number" ? decoded.exp : undefined;
    const exp = expSeconds !== undefined ? new Date(expSeconds * 1000) : undefined;

    await ensureTtlIndex(db, tenantId);
    await db.collection(REVOKED_COLLECTION).updateOne(
        { _id: jtiId(jti) as any },
        {
            $set: {
                type: "jti",
                jti,
                tenant: tenantId,
                sub: typeof decoded?.sub === "string" ? decoded.sub : null,
                ...(exp ? { exp } : {}),
                revokedAt: new Date(),
            },
        },
        { upsert: true },
    );
    return { revoked: true, jti };
}

/**
 * Revoke **every token of a subject** (`sub` claim) issued up to now. A token issued
 * after the call stays valid — that is the "log out everywhere" switch.
 */
export async function revokeAllForSubject(
    tenantId: string,
    subject: string,
): Promise<{ subject: string; revoked: true }> {
    const db = tenantDb(tenantId);
    if (!db) {
        throw new Error(`revocation: no database for tenant '${tenantId}'`);
    }

    await db.collection(REVOKED_COLLECTION).updateOne(
        { _id: subId(subject) as any },
        {
            $set: {
                type: "sub",
                tenant: tenantId,
                sub: subject,
                /** Epoch seconds — `iat` is an epoch second too. */
                before: Math.floor(Date.now() / 1000),
                revokedAt: new Date(),
            },
        },
        { upsert: true },
    );
    return { subject, revoked: true };
}

/** `"not revoked"` answers kept for `cacheTtlMs` — one process, dropped on reset. */
const revocationCache = new Map<string, { until: number }>();
const MAX_CACHE_ENTRIES = 10_000;

/**
 * What `server.jwt.revocation` asks the framework to do — **nothing unless the app
 * opted in** (`true`, or `{ cacheTtlMs }`). Default: no per-request lookup; the app
 * plugs its own check through `server.jwt.onVerify`, or calls `api.tokens` itself.
 */
export function revocationEnabled(): { enabled: boolean; cacheTtlMs: number } {
    const value = cfg.server.jwt?.revocation;
    if (value === true) return { enabled: true, cacheTtlMs: 0 };
    if (value && typeof value === "object") {
        return {
            enabled: value.enabled !== false,
            cacheTtlMs: Number.isFinite(Number(value.cacheTtlMs)) ? Math.max(0, Number(value.cacheTtlMs)) : 0,
        };
    }
    return { enabled: false, cacheTtlMs: 0 };
}

/**
 * Is that token revoked? Reads at most two rows (`jti:` and `sub:`), one keyed
 * lookup. A missing database answers `false` — the request will fail on its own DB
 * call anyway; a database error is **not** swallowed (the request fails).
 *
 * `cacheTtlMs` (opt-in, `server.jwt.revocation.cacheTtlMs`) caches a **"not
 * revoked"** answer for that many ms: a burst of requests from one token costs one
 * lookup instead of one per request. A **revoked** answer is never cached as valid
 * (and, once revoked, the token stays revoked) — so a revocation is visible after
 * at most `cacheTtlMs`.
 */
export async function isTokenRevoked(
    tenantId: string,
    decoded: Record<string, any> | null | undefined,
    cacheTtlMs = 0,
): Promise<boolean> {
    if (!decoded) return false;

    const ids: string[] = [];
    if (typeof decoded.jti === "string" && decoded.jti) ids.push(jtiId(decoded.jti));
    if (typeof decoded.sub === "string" && decoded.sub) ids.push(subId(decoded.sub));
    if (!ids.length) return false;

    const cacheKey = `${tenantId}|${decoded.jti ?? ""}|${decoded.sub ?? ""}|${decoded.iat ?? ""}`;
    if (cacheTtlMs > 0) {
        const hit = revocationCache.get(cacheKey);
        if (hit && hit.until > Date.now()) return false; // a positive answer is never cached
    }

    const db = tenantDb(tenantId);
    if (!db) return false;

    const rows = await db.collection(REVOKED_COLLECTION).find({ _id: { $in: ids } as any }).toArray();
    let revoked = false;
    for (const row of rows as any[]) {
        if (row.type === "jti") { revoked = true; break; }
        if (row.type === "sub") {
            const iat = typeof decoded.iat === "number" ? decoded.iat : 0;
            if (iat <= Number(row.before ?? 0)) { revoked = true; break; }
        }
    }

    if (!revoked && cacheTtlMs > 0) {
        revocationCache.set(cacheKey, { until: Date.now() + cacheTtlMs });
        // bounded: drop the oldest entries rather than growing without end
        if (revocationCache.size > MAX_CACHE_ENTRIES) {
            const oldest = revocationCache.keys().next().value;
            if (oldest !== undefined) revocationCache.delete(oldest);
        }
    }
    return revoked;
}

/** Test helper — forget the cached "index ensured" marks and the answer cache. */
export function resetRevocationCache(): void {
    ensured.clear();
    revocationCache.clear();
}
