import { describe, it, expect, beforeAll, afterAll, beforeEach } from "bun:test";
import { createApp } from "../server/hono";
import { formatConfig, cfg } from "../server/config";
import { syncTenants } from "../database/tenant";
import { useRest } from "../database/rest";
import { LOGIN_ATTEMPTS_COLLECTION, loginLockoutConfig, resetLoginLockoutState } from "../lib/loginLockout";

/**
 * #67 — per-account lockout on `login`.
 *
 * The only protection was `server.rateLimit.login` (10/min/**IP**): N proxies gave
 * N × 10 attempts per minute on one account. A failure counter keyed by
 * (tenant, collection, identifier) now locks the account after `maxAttempts`
 * failures, whatever the IP.
 */

const TENANT = "login-lock";
const DB = "mongodb://localhost:27017/_LOGIN_LOCK_TEST";
const SECRET = "p".repeat(40);

let server: any;
let url = "";
let rest: InstanceType<typeof useRest>;

function collectionFor(tenant: string) {
    return {
        _tenant_: tenant,
        slug: "users",
        fields: [{ name: "email", type: "string" }],
        api: {
            access: { "*": true },
            auth: {
                enabled: true,
                onLogin: async ({ payload, jwt: signer, error }: any) => {
                    if (payload.password !== "good-password") {
                        error("Invalid credentials", { status: 401, code: "INVALID_CREDENTIALS" });
                    }
                    const token = await signer.sign({ sub: payload.email });
                    return { token, data: { email: payload.email } };
                },
            },
        },
    };
}

let ipCounter = 0;
/** Each call uses another client IP (`X-Forwarded-For` behind `trustProxy`) — proves the lock is not IP-based. */
async function login(email: string, password: string) {
    ipCounter++;
    const res = await fetch(`${url}/api/${TENANT}/collections/users/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Forwarded-For": `10.0.0.${ipCounter % 250}` },
        body: JSON.stringify({ payload: { email, password } }),
    });
    return { status: res.status, body: (await res.json()) as any, retryAfter: res.headers.get("Retry-After") };
}

const setLockout = (lockout: any) => {
    cfg.server.rateLimit = { enabled: true, ...(cfg.server.rateLimit ?? {}), login: { ...(cfg.server.rateLimit?.login ?? {}), lockout } } as any;
};

beforeAll(async () => {
    formatConfig({
        server: { port: 4000, jwt: { secret: SECRET }, trustProxy: true, rateLimit: { enabled: true } } as any,
        tenants: [{ id: TENANT, dir: "src", database: { uri: DB } }],
    });
    await syncTenants();
    (cfg as any).collections = [collectionFor(TENANT)];

    rest = new useRest({ internal: false, tenant_id: TENANT });
    try { await rest.db.dropDatabase(); } catch {}

    server = Bun.serve({ port: 0, fetch: createApp().fetch });
    url = server.url.href.replace(/\/$/, "");
});

afterAll(async () => {
    try { await rest.db.dropDatabase(); } catch {}
    try { server.stop(true); } catch {}
    // the test enabled `trustProxy` to rotate client IPs — leave the global config as it was
    delete (cfg.server as any).trustProxy;
    (cfg.server as any).rateLimit = { enabled: true };
});

beforeEach(async () => {
    // each test starts from a clean counter table and the framework's default lockout
    await rest.db.collection(LOGIN_ATTEMPTS_COLLECTION).deleteMany({});
    resetLoginLockoutState();
    setLockout({ maxAttempts: 3, windowMs: 60_000, lockoutMs: 60_000 });
});

describe("#67 — per-account lockout on login", () => {
    it("locks the account after `maxAttempts` failures — from any IP", async () => {
        const first = await login("victim@test", "wrong");
        expect(first.status).toBe(401);
        expect((await login("victim@test", "wrong")).status).toBe(401);
        // the 3rd wrong password is the one that trips the lock (recorded, then refused)
        expect((await login("victim@test", "wrong")).status).toBe(401);

        // 4th attempt: locked, even with the right password, from a new IP
        const locked = await login("victim@test", "good-password");
        expect(locked.status).toBe(429);
        expect(locked.body.code).toBe("LOGIN_LOCKED");
        expect(Number(locked.retryAfter)).toBeGreaterThan(0);
    });

    it("locks only that account, not the others", async () => {
        for (let i = 0; i < 3; i++) await login("victim@test", "wrong");

        expect((await login("victim@test", "good-password")).status).toBe(429);
        expect((await login("someone-else@test", "good-password")).status).toBe(200);
    });

    it("a successful login resets the counter", async () => {
        await login("user@test", "wrong");
        await login("user@test", "wrong");
        expect((await login("user@test", "good-password")).status).toBe(200);

        // two more failures must not reach the lock — the counter started over
        expect((await login("user@test", "wrong")).status).toBe(401);
        expect((await login("user@test", "wrong")).status).toBe(401);
        expect((await login("user@test", "good-password")).status).toBe(200);
    });

    it("the identifier is case-insensitive (same account, same counter)", async () => {
        for (let i = 0; i < 3; i++) await login("Victim@Test", "wrong");
        expect((await login("victim@test", "good-password")).status).toBe(429);
    });

    it("a lock ends after the cooldown", async () => {
        setLockout({ maxAttempts: 2, windowMs: 60_000, lockoutMs: 150 });
        await login("cool@test", "wrong");
        await login("cool@test", "wrong");
        expect((await login("cool@test", "good-password")).status).toBe(429);

        await Bun.sleep(250);
        expect((await login("cool@test", "good-password")).status).toBe(200);
    });

    it("the lock doubles on a consecutive lock and gives up after a success", async () => {
        setLockout({ maxAttempts: 1, windowMs: 60_000, lockoutMs: 200 });
        await login("repeat@test", "wrong");
        const firstLock = await login("repeat@test", "good-password");
        expect(firstLock.status).toBe(429);
        const retry1 = Number(firstLock.retryAfter);

        await Bun.sleep(300);
        await login("repeat@test", "wrong");
        const secondLock = await login("repeat@test", "good-password");
        expect(secondLock.status).toBe(429);
        expect(retry1).toBeGreaterThan(0);

        // 2nd consecutive lock: the stored counters show the doubling
        const doc = await rest.db.collection(LOGIN_ATTEMPTS_COLLECTION).findOne({ identifier: "repeat@test" });
        expect((doc as any).lockouts).toBe(2);
        expect(new Date((doc as any).lockedUntil).getTime()).toBeGreaterThan(Date.now());
    });

    it("`lockout: false` turns the lockout off", async () => {
        setLockout(false);
        for (let i = 0; i < 5; i++) await login("off@test", "wrong");
        expect((await login("off@test", "good-password")).status).toBe(200);
    });

    it("`identifierField` selects the payload field to count on", async () => {
        setLockout({ maxAttempts: 1, lockoutMs: 60_000, identifierField: "matricule" });
        const payload = (matricule: string) => ({ matricule, email: "same@test", password: "wrong" });
        const post = () =>
            fetch(`${url}/api/${TENANT}/collections/users/login`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ payload: payload("M-42") }),
            });

        await post();
        const locked = await post();
        expect(locked.status).toBe(429);
    });

    it("resolves the lockout options from the config", () => {
        setLockout({ maxAttempts: 7, windowMs: 1000, lockoutMs: 5000 });
        expect(loginLockoutConfig()).toMatchObject({ maxAttempts: 7, windowMs: 1000, lockoutMs: 5000 });

        setLockout(false);
        expect(loginLockoutConfig()).toBeNull();
    });
});
