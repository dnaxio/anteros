import type { Db } from "mongodb";
import { cfg } from "../server/config";
import { logger } from "../utils/logger";

/**
 * Login lockout (#67) — a per-**account** counter that complements the per-IP
 * rate limit (`server.rateLimit.login`).
 *
 * The IP limiter follows the client, not the target: `N` proxies give `N × 10`
 * attempts per minute on one account, and nothing ever tells the account owner.
 * A failure counter keyed by (tenant, collection, identifier) stops that:
 *
 * - `maxAttempts` failures inside `windowMs` → the account is locked for
 *   `lockoutMs` (doubling on each consecutive lock, capped at 24 h);
 * - while locked, `login` answers `429 LOGIN_LOCKED` with `Retry-After`, before
 *   `onLogin` runs;
 * - a successful login clears the counter.
 *
 * Rows live in the tenant's `_login_attempts_` collection with a TTL index on
 * `expiresAt`, so the state survives a restart and a lock expires on its own.
 * The lockout is on by default; `server.rateLimit.login.lockout: false` turns it
 * off (and `server.rateLimit.enabled: false` disables the whole family).
 */

export const LOGIN_ATTEMPTS_COLLECTION = "_login_attempts_";

export type LoginLockoutConfig = {
    maxAttempts: number;
    windowMs: number;
    lockoutMs: number;
    /** Payload field holding the account identifier. Unset → auto-detected. */
    identifierField?: string;
};

const DEFAULT_MAX_ATTEMPTS = 5;
const DEFAULT_WINDOW_MS = 15 * 60_000;
const DEFAULT_LOCKOUT_MS = 15 * 60_000;
/** A progressive lock never grows past this. */
const MAX_LOCKOUT_MS = 24 * 60 * 60_000;

/** Payload keys that usually carry the account identifier, in this order. */
const IDENTIFIER_FIELDS = [
    "email",
    "username",
    "login",
    "identifier",
    "identifiant",
    "phone",
    "telephone",
    "matricule",
    "user",
];

/** Tenants whose `_login_attempts_` TTL index was already ensured (one try per process). */
const ensured = new Set<string>();

function positive(value: unknown, fallback: number): number {
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? n : fallback;
}

/**
 * `server.rateLimit.login.lockout` resolved — `null` when disabled
 * (`lockout: false`, or the whole `rateLimit` block disabled).
 */
export function loginLockoutConfig(): LoginLockoutConfig | null {
    if (cfg.server.rateLimit?.enabled === false) return null;
    const value = cfg.server.rateLimit?.login?.lockout;
    if (value === false) return null;
    const opts = value && typeof value === "object" ? value : {};
    return {
        maxAttempts: Math.max(1, Math.floor(positive(opts.maxAttempts, DEFAULT_MAX_ATTEMPTS))),
        windowMs: positive(opts.windowMs, DEFAULT_WINDOW_MS),
        lockoutMs: positive(opts.lockoutMs, DEFAULT_LOCKOUT_MS),
        ...(typeof opts.identifierField === "string" && opts.identifierField
            ? { identifierField: opts.identifierField }
            : {}),
    };
}

/**
 * The account identifier a login payload refers to — `identifierField` when
 * configured, the first known key present otherwise. `null` when the payload
 * carries none: the failure cannot be attributed to an account.
 */
export function loginIdentifierFromPayload(payload: unknown, lock: LoginLockoutConfig): string | null {
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
    const record = payload as Record<string, unknown>;
    const fields = lock.identifierField ? [lock.identifierField] : IDENTIFIER_FIELDS;
    for (const name of fields) {
        const value = record[name];
        if (typeof value === "string" && value.trim()) return value.trim().toLowerCase();
        if (typeof value === "number" && Number.isFinite(value)) return String(value);
    }
    return null;
}

function tenantDb(tenantId: string): Db | null {
    return cfg.tenants?.find((t) => t.id === tenantId)?.database?.db ?? null;
}

/** Row id: a digest of the target so the `_id` stays short and free of odd characters. */
function attemptId(tenantId: string, collection: string, identifier: string): string {
    const digest = new Bun.CryptoHasher("sha256")
        .update(`${tenantId}\u0000${collection}\u0000${identifier}`)
        .digest("hex");
    return `login:${digest}`;
}

async function ensureTtlIndex(db: Db, tenantId: string): Promise<void> {
    if (ensured.has(tenantId)) return;
    try {
        await db.collection(LOGIN_ATTEMPTS_COLLECTION).createIndex(
            { expiresAt: 1 },
            { name: "expiresAt_1_ttl", expireAfterSeconds: 0, background: true },
        );
        ensured.add(tenantId);
    } catch (err: any) {
        logger.file("warn", "login lockout: failed to ensure the TTL index", {
            tenant: tenantId, error: err?.message ?? String(err),
        });
    }
}

const ms = (value: unknown): number => (value instanceof Date ? value.getTime() : new Date(value as any).getTime() || 0);

export type LoginLockState = { locked: boolean; retryAfterSeconds?: number };

/**
 * Is the account locked right now? One keyed read; a missing database answers
 * "not locked" (the login's own DB call fails on its own).
 */
export async function checkLoginLock(
    tenantId: string,
    collection: string,
    identifier: string,
    lock: LoginLockoutConfig,
): Promise<LoginLockState> {
    const db = tenantDb(tenantId);
    if (!db) return { locked: false };

    const doc = await db.collection(LOGIN_ATTEMPTS_COLLECTION).findOne({ _id: attemptId(tenantId, collection, identifier) as any });
    const lockedUntil = (doc as any)?.lockedUntil ? ms((doc as any).lockedUntil) : 0;
    if (lockedUntil > Date.now()) {
        return { locked: true, retryAfterSeconds: Math.max(1, Math.ceil((lockedUntil - Date.now()) / 1000)) };
    }
    return { locked: false };
}

export type LoginFailureState = {
    /** Failures recorded in the current window (after this one). */
    attempts: number;
    /** `true` when this failure locked the account. */
    locked: boolean;
    lockouts: number;
    lockedUntil?: Date;
    retryAfterSeconds?: number;
};

/**
 * Record one failed login. The counter lives in the current window; reaching
 * `maxAttempts` locks the account for `lockoutMs` doubled by the number of
 * consecutive locks (capped at 24 h) and restarts the counter.
 */
export async function recordLoginFailure(
    tenantId: string,
    collection: string,
    identifier: string,
    lock: LoginLockoutConfig,
): Promise<LoginFailureState | null> {
    const db = tenantDb(tenantId);
    if (!db) return null;

    const now = Date.now();
    const _id = attemptId(tenantId, collection, identifier) as any;
    const col = db.collection(LOGIN_ATTEMPTS_COLLECTION);

    const doc: any = await col.findOne({ _id });
    let attempts = Number(doc?.attempts ?? 0);
    let lockouts = Number(doc?.lockouts ?? 0);
    let windowStart = doc?.windowStart ? ms(doc.windowStart) : now;
    const previousLock = doc?.lockedUntil ? ms(doc.lockedUntil) : 0;

    // a lock that already ended, or a window that elapsed → fresh count
    if ((previousLock && previousLock <= now) || now - windowStart > lock.windowMs) {
        attempts = 0;
        windowStart = now;
    }

    attempts += 1;
    let lockedUntil: Date | undefined;
    if (attempts >= lock.maxAttempts) {
        lockouts += 1;
        const duration = Math.min(lock.lockoutMs * 2 ** (lockouts - 1), MAX_LOCKOUT_MS);
        lockedUntil = new Date(now + duration);
        attempts = 0;
        windowStart = now;
    }

    const expiresAt = lockedUntil
        ? new Date(lockedUntil.getTime() + lock.windowMs)
        : new Date(windowStart + lock.windowMs);

    await ensureTtlIndex(db, tenantId);
    await col.updateOne(
        { _id },
        {
            $set: {
                tenant: tenantId,
                collection,
                identifier,
                attempts,
                windowStart: new Date(windowStart),
                lockouts,
                lockedUntil: lockedUntil ?? null,
                expiresAt,
                updatedAt: new Date(now),
            },
        },
        { upsert: true },
    );

    if (lockedUntil) {
        logger.file("warn", "login lockout: account locked after repeated failures", {
            tenant: tenantId, collection, attempts: lock.maxAttempts, lockouts,
            lockedUntil: lockedUntil.toISOString(),
        });
    }

    return {
        attempts,
        locked: !!lockedUntil,
        lockouts,
        ...(lockedUntil ? { lockedUntil, retryAfterSeconds: Math.max(1, Math.ceil((lockedUntil.getTime() - now) / 1000)) } : {}),
    };
}

/** A successful login clears the account's failure counter (and its lock history). */
export async function clearLoginAttempts(tenantId: string, collection: string, identifier: string): Promise<void> {
    const db = tenantDb(tenantId);
    if (!db) return;
    await db.collection(LOGIN_ATTEMPTS_COLLECTION).deleteOne({ _id: attemptId(tenantId, collection, identifier) as any });
}

/** Test helper — forget the cached "index ensured" marks. */
export function resetLoginLockoutState(): void {
    ensured.clear();
}
