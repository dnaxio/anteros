import { afterAll, beforeEach, describe, it, expect } from "bun:test";
import { mkdtemp, rm, mkdir, writeFile, chmod } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultConfig } from "../lib/config";
import { MdbError } from "../lib/errors";
import {
    SECRET_SERVICE,
    backupPasswordFromStore,
    deleteSecret,
    getSecret,
    listSecrets,
    resetSecretStore,
    resolveBackupEnv,
    secretsAvailable,
    setSecret,
    useSecretStore,
    type SecretStore,
} from "../lib/secrets";
import { runBackup } from "../lib/backup";

/** An in-memory stand-in for Bun.secrets — the real Keychain is never touched by tests. */
function memoryStore(): SecretStore & { data: Map<string, string> } {
    const data = new Map<string, string>();
    return {
        data,
        async get({ service, name }) {
            return data.get(`${service}/${name}`) ?? null;
        },
        async set({ service, name, value }) {
            data.set(`${service}/${name}`, value);
        },
        async delete({ service, name }) {
            return data.delete(`${service}/${name}`);
        },
    };
}

const tmp = await mkdtemp(join(tmpdir(), "mdb-secrets-"));
afterAll(async () => {
    resetSecretStore();
    await rm(tmp, { recursive: true, force: true });
});

let store: ReturnType<typeof memoryStore>;
beforeEach(() => {
    store = memoryStore();
    useSecretStore(store);
});

describe("OS secret store — Bun.secrets backend", () => {
    it("stores under service 'mdb' and reads it back", async () => {
        await setSecret("backup.password", "s3cret");
        expect(store.data.get(`${SECRET_SERVICE}/backup.password`)).toBe("s3cret");
        expect(await getSecret("backup.password")).toBe("s3cret");
        expect(await getSecret("auth.password")).toBeNull();
    });

    it("replaces an existing value", async () => {
        await setSecret("backup.password", "one");
        await setSecret("backup.password", "two");
        expect(await getSecret("backup.password")).toBe("two");
    });

    it("deletes a secret and reports whether it existed", async () => {
        await setSecret("backup.password", "x");
        expect(await deleteSecret("backup.password")).toBe(true);
        expect(await deleteSecret("backup.password")).toBe(false);
        expect(await getSecret("backup.password")).toBeNull();
    });

    it("refuses an unknown name and an empty value", async () => {
        await expect(setSecret("nope", "x")).rejects.toThrow(MdbError);
        await expect(setSecret("backup.password", "")).rejects.toThrow(/non-empty/);
    });

    it("lists which names hold a value without exposing them", async () => {
        await setSecret("backup.password", "x");
        expect(await listSecrets()).toEqual([
            { name: "backup.password", stored: true },
            { name: "auth.password", stored: false },
            { name: "destination.password", stored: false },
            { name: "destination.secretAccessKey", stored: false },
        ]);
    });

    it("a missing store reads as null and refuses to write", async () => {
        useSecretStore(null);
        expect(await secretsAvailable()).toBe(false);
        expect(await getSecret("backup.password")).toBeNull();
        expect(await deleteSecret("backup.password")).toBe(false);
        await expect(setSecret("backup.password", "x")).rejects.toThrow(/not available/);
    });

    it("a store that throws (no keyring session) reads as null instead of crashing", async () => {
        useSecretStore({
            async get() {
                throw new Error("no secret service");
            },
            async set() {
                throw new Error("no secret service");
            },
            async delete() {
                throw new Error("no secret service");
            },
        });
        expect(await secretsAvailable()).toBe(false);
        expect(await getSecret("backup.password")).toBeNull();
        await expect(setSecret("backup.password", "x")).rejects.toThrow(/Could not store/);
    });
});

describe("backup password from the secret store", () => {
    it("a dedicated backup user reads backup.password", async () => {
        const config = defaultConfig();
        config.auth.enabled = true;
        config.backup.username = "mdb_backup";
        await setSecret("backup.password", "backuppass");
        await setSecret("auth.password", "adminpass");
        expect(await backupPasswordFromStore(config)).toBe("backuppass");
    });

    it("with no backup.username it tries auth.password first, then backup.password", async () => {
        const config = defaultConfig();
        config.auth.enabled = true;
        await setSecret("auth.password", "adminpass");
        expect(await backupPasswordFromStore(config)).toBe("adminpass");

        useSecretStore(memoryStore());
        await setSecret("backup.password", "backuppass");
        expect(await backupPasswordFromStore(config)).toBe("backuppass");
    });

    it("resolveBackupEnv injects MDB_BACKUP_PASSWORD when config and env are empty", async () => {
        const config = defaultConfig();
        config.auth.enabled = true;
        config.backup.username = "mdb_backup";
        await setSecret("backup.password", "backuppass");

        const env = await resolveBackupEnv(config, {});
        expect(env.MDB_BACKUP_PASSWORD).toBe("backuppass");
    });

    it("the config password and the env win over the store", async () => {
        const config = defaultConfig();
        config.auth.enabled = true;
        config.backup.username = "mdb_backup";
        await setSecret("backup.password", "fromstore");

        config.backup.password = "fromconfig";
        expect((await resolveBackupEnv(config, {})).MDB_BACKUP_PASSWORD).toBeUndefined();

        config.backup.password = "";
        const env = await resolveBackupEnv(config, { MDB_BACKUP_PASSWORD: "fromenv" });
        expect(env.MDB_BACKUP_PASSWORD).toBe("fromenv");
    });

    it("no store lookup when auth is disabled", async () => {
        const config = defaultConfig();
        await setSecret("backup.password", "x");
        const env = await resolveBackupEnv(config, {});
        expect(env.MDB_BACKUP_PASSWORD).toBeUndefined();
    });
});

describe("runBackup uses the secret store end to end", () => {
    it("the mongodump URI carries the password found in the store", async () => {
        const bin = join(tmp, "bin");
        await mkdir(bin, { recursive: true });
        const log = join(tmp, "calls.log");
        const tool = join(bin, "mongodump");
        await writeFile(
            tool,
            `#!/bin/bash\necho "$@" >> "${log}"\nfor a in "$@"; do case "$a" in --archive=*) echo data > "\${a#--archive=}";; esac; done\nexit 0\n`,
        );
        await chmod(tool, 0o755);

        const config = defaultConfig();
        config.auth.enabled = true;
        config.backup.username = "mdb_backup";
        config.backup.directory = join(tmp, "archives");
        await setSecret("backup.password", "backuppass");

        const env: Record<string, string | undefined> = { ...process.env, PATH: `${bin}:${process.env.PATH}` };
        // no MDB_BACKUP_PASSWORD in env: the store must supply it
        delete env.MDB_BACKUP_PASSWORD;
        delete env.MDB_ADMIN_PASSWORD;

        await runBackup(config, { env, journal: false });
        const calls = await Bun.file(log).text();
        expect(calls).toContain("mongodb://mdb_backup:backuppass@127.0.0.1:27017/?authSource=admin");
    });

    it("fails with BACKUP_NO_PASSWORD when the store has nothing either", async () => {
        const config = defaultConfig();
        config.auth.enabled = true;
        config.backup.username = "mdb_backup";
        config.backup.directory = join(tmp, "archives2");
        const env: Record<string, string | undefined> = { ...process.env };
        delete env.MDB_BACKUP_PASSWORD;
        delete env.MDB_ADMIN_PASSWORD;
        await expect(runBackup(config, { env, journal: false })).rejects.toThrow(/backup password/);
    });
});
