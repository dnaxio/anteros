import { MdbError } from "./errors";
import type { MdbConfig } from "./config";

/**
 * Credentials in the OS secret store — **`Bun.secrets`** (Bun 1.3+): the macOS
 * Keychain, libsecret on Linux (GNOME Keyring / KWallet), the Windows Credential
 * Manager. https://bun.com/docs/runtime/secrets
 *
 * Service `mdb`, one entry per credential name:
 *
 *   mdb secret set backup.password  …
 *   mdb secret get backup.password
 *   mdb secret delete backup.password
 *
 * `mdb backup` / `mdb backup restore` read `backup.password` from the store when
 * `[backup] password` is empty and `MDB_BACKUP_PASSWORD` is not in the environment.
 * The destination credentials (`backup.destination.<n>.password` for SFTP,
 * `backup.destination.<n>.secretAccessKey` for S3) fall back to the same store
 * when a destination leaves them empty.
 *
 * ⚠ The systemd timer runs as root, with no login keyring: on a Debian/Ubuntu
 * server put the password in `/etc/mdb/backup.env` (read via `EnvironmentFile=`),
 * not only in the keychain.
 */

export const SECRET_SERVICE = "mdb";

/** The credential names `mdb` knows about. */
export const SECRET_NAMES = ["backup.password", "auth.password", "destination.password", "destination.secretAccessKey"] as const;
export type SecretName = (typeof SECRET_NAMES)[number];

export type SecretStore = {
    get(options: { service: string; name: string }): Promise<string | null>;
    set(options: { service: string; name: string; value: string }): Promise<unknown>;
    delete(options: { service: string; name: string }): Promise<boolean>;
};

const defaultStore: SecretStore | null = (Bun as any).secrets ?? null;
let store: SecretStore | null = defaultStore;

/** Swap the secret store — a test passes a fake; `null` simulates a machine without one. */
export function useSecretStore(next: SecretStore | null): void {
    store = next;
}

/** Back to the OS store (`Bun.secrets`). */
export function resetSecretStore(): void {
    store = defaultStore;
}

/** Whether the OS secret store is reachable (Bun.secrets present and answering). */
export async function secretsAvailable(): Promise<boolean> {
    if (!store) return false;
    try {
        await store.get({ service: SECRET_SERVICE, name: "auth.password" });
        return true;
    } catch {
        return false;
    }
}

export function assertSecretName(name: string): SecretName {
    const value = String(name ?? "").trim();
    if (!(SECRET_NAMES as readonly string[]).includes(value)) {
        throw new MdbError(`Unknown secret '${name}' — known: ${SECRET_NAMES.join(", ")}`, "SECRET_UNKNOWN");
    }
    return value as SecretName;
}

/** Read a secret — `null` when absent, when the store is missing, or when it refuses (no keyring session). */
export async function getSecret(name: string): Promise<string | null> {
    const key = assertSecretName(name);
    if (!store) return null;
    try {
        const value = await store.get({ service: SECRET_SERVICE, name: key });
        return value === undefined ? null : value;
    } catch {
        return null;
    }
}

/** Store (or replace) a secret. */
export async function setSecret(name: string, value: string): Promise<void> {
    const key = assertSecretName(name);
    if (typeof value !== "string" || value === "") {
        throw new MdbError(`A non-empty value is required for '${key}'`, "SECRET_VALUE_REQUIRED");
    }
    if (!store) {
        throw new MdbError(
            "Bun.secrets is not available on this machine — use the environment (MDB_BACKUP_PASSWORD) or /etc/mdb/backup.env",
            "SECRET_STORE_UNAVAILABLE",
        );
    }
    try {
        await store.set({ service: SECRET_SERVICE, name: key, value });
    } catch (err: any) {
        throw new MdbError(`Could not store '${key}' in the OS secret store: ${err?.message ?? err}`, "SECRET_STORE_FAILED");
    }
}

/** Delete a secret — `true` when one was removed. */
export async function deleteSecret(name: string): Promise<boolean> {
    const key = assertSecretName(name);
    if (!store) return false;
    try {
        return Boolean(await store.delete({ service: SECRET_SERVICE, name: key }));
    } catch {
        return false;
    }
}

/** Which of the known names actually hold a value right now (without returning the values). */
export async function listSecrets(): Promise<Array<{ name: SecretName; stored: boolean }>> {
    const out: Array<{ name: SecretName; stored: boolean }> = [];
    for (const name of SECRET_NAMES) out.push({ name, stored: (await getSecret(name)) !== null });
    return out;
}

/**
 * The password `mdb backup` uses, from the OS secret store:
 * `backup.password` for the backup user, `auth.password` when the backup runs as
 * the admin account (`backup.username` empty).
 */
export async function backupPasswordFromStore(config: MdbConfig): Promise<string | null> {
    const names: SecretName[] = config.backup.username ? ["backup.password"] : ["auth.password", "backup.password"];
    for (const name of names) {
        const value = await getSecret(name);
        if (value) return value;
    }
    return null;
}

/**
 * The environment a `mongodump` / `mongorestore` command runs with: the given
 * env, plus `MDB_BACKUP_PASSWORD` from the OS secret store when the config
 * leaves `backup.password` empty and the env does not already carry it.
 */
export async function resolveBackupEnv(
    config: MdbConfig,
    env: Record<string, string | undefined> = process.env,
): Promise<Record<string, string | undefined>> {
    const out = { ...env };
    if (!config.auth.enabled) return out;
    if (config.backup.password || out.MDB_BACKUP_PASSWORD) return out;
    const secret = await backupPasswordFromStore(config);
    if (secret) out.MDB_BACKUP_PASSWORD = secret;
    return out;
}
