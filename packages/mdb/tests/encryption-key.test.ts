import { afterAll, describe, it, expect } from "bun:test";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultConfig, formatConfig, parseConfig, setConfigValue } from "../lib/config";
import { MdbError } from "../lib/errors";
import { encryptionBlock } from "../lib/mongodConf";
import {
    ENCRYPTION_KEY_BYTES,
    ENCRYPTION_KEY_CHARS,
    generateEncryptionKeyContent,
    keyfileSudoCommand,
    keyfileState,
    writeEncryptionKey,
} from "../lib/keyfile";
import { createProgram } from "../lib/cli";

const tmp = await mkdtemp(join(tmpdir(), "mdb-encryption-key-"));
afterAll(async () => {
    await rm(tmp, { recursive: true, force: true });
});

/** A percona config file in tmp — the CLI reads it through --config. */
async function perconaConfig(name: string, keyFile: string): Promise<string> {
    const config = defaultConfig();
    config.install.edition = "percona";
    config.encryption.enabled = true;
    config.encryption.type = "keyfile";
    config.encryption.keyFile = keyFile;
    const file = join(tmp, name);
    await writeFile(file, formatConfig(config));
    return file;
}

describe("encryption key content — in-process generation", () => {
    it("32 random bytes, base64 → 44 characters", () => {
        const content = generateEncryptionKeyContent();
        expect(content).toHaveLength(ENCRYPTION_KEY_CHARS);
        expect(ENCRYPTION_KEY_CHARS).toBe(44);
        expect(Buffer.from(content, "base64")).toHaveLength(ENCRYPTION_KEY_BYTES);
        expect(content).toMatch(/^[A-Za-z0-9+/]+=*$/);
    });

    it("every call produces a different key", () => {
        expect(generateEncryptionKeyContent()).not.toBe(generateEncryptionKeyContent());
    });
});

describe("encryption key — the sudo command (mode 0600)", () => {
    it("writes through a heredoc, chmod 600, chown mongodb, and refuses to overwrite without force", () => {
        const cmd = keyfileSudoCommand("/etc/mongod-keyfile", "QUJD", false, { kind: "encryption" });
        expect(cmd).toContain("sudo install -d -o mongodb -g mongodb -m 700 '/etc'");
        expect(cmd).toContain("<<'EOF'\nQUJD\nEOF");
        expect(cmd).toContain("sudo chmod 600 '/etc/mongod-keyfile'");
        expect(cmd).toContain("sudo chown mongodb:mongodb '/etc/mongod-keyfile'");
        expect(cmd).toContain("encryption key file $1 already exists — use --force to overwrite");
        expect(cmd).toContain("'0'");
        expect(cmd).not.toContain("chmod 400");
    });

    it("`force` flips the guard flag to 1 — the replica set default keeps mode 400", () => {
        expect(keyfileSudoCommand("/etc/mongod-keyfile", "QUJD", true, { kind: "encryption" })).toContain("'1'");
        expect(keyfileSudoCommand("/etc/mongodb/keyfile", "QUJD", false)).toContain("sudo chmod 400");
    });
});

describe("writeEncryptionKey", () => {
    it("writes locally: 44 chars of base64 and mode 0600 (the keyfile itself is 0400)", async () => {
        const file = join(tmp, "enc.key");
        const result = await writeEncryptionKey(file);
        expect(result).toEqual({ path: file, chars: ENCRYPTION_KEY_CHARS, mode: "local" });

        const written = await Bun.file(file).text();
        expect(written).toHaveLength(ENCRYPTION_KEY_CHARS);
        expect(Buffer.from(written, "base64")).toHaveLength(ENCRYPTION_KEY_BYTES);
        expect((await stat(file)).mode & 0o777).toBe(0o600);
    });

    it("refuses an existing key without `force` (ENCRYPTION_KEY_EXISTS), overwrites with it", async () => {
        const file = join(tmp, "enc-existing.key");
        await writeFile(file, generateEncryptionKeyContent(), { mode: 0o600 });

        try {
            await writeEncryptionKey(file);
            throw new Error("expected ENCRYPTION_KEY_EXISTS");
        } catch (err) {
            expect((err as MdbError).code).toBe("ENCRYPTION_KEY_EXISTS");
            expect((err as MdbError).message).toContain("already exists");
        }

        const replacement = generateEncryptionKeyContent();
        await writeEncryptionKey(file, { content: replacement, force: true });
        expect(await Bun.file(file).text()).toBe(replacement);
    });

    it("the sudo fallback shows the 0600 command", async () => {
        let seen = "";
        // force the sudo branch: a file that exists but is not readable by this user is the real case;
        // here we point at a directory we cannot write (chmod 0500)
        const { chmod } = await import("node:fs/promises");
        const locked = join(tmp, "locked");
        await Bun.write(join(locked, ".keep"), "");
        await chmod(locked, 0o500);
        try {
            const result = await writeEncryptionKey(join(locked, "enc.key"), {
                content: "QUJD",
                sudo: async (command) => {
                    seen = command;
                    return 0;
                },
            });
            expect(result.mode).toBe("sudo");
            expect(seen).toContain("sudo chmod 600");
            expect(seen).toContain("encryption key file $1 already exists");
        } finally {
            await chmod(locked, 0o700);
        }
    });
});

describe("encryption.keyFile — validated as an absolute path", () => {
    it("accepts an absolute path, refuses a shell metacharacter or a relative path", () => {
        const config = defaultConfig();
        setConfigValue(config, "encryption.keyFile", "/var/lib/mdb/encryption.key");
        expect(config.encryption.keyFile).toBe("/var/lib/mdb/encryption.key");
        expect(() => setConfigValue(config, "encryption.keyFile", "/etc/x; rm -rf /")).toThrow(MdbError);
        expect(() => setConfigValue(config, "encryption.keyFile", "relative.key")).toThrow(MdbError);
        expect(() => setConfigValue(config, "encryption.keyFile", "/etc/../key")).toThrow(MdbError);
        // "" is allowed at the key level — the encryption rule then names the missing file
        setConfigValue(config, "encryption.keyFile", "");
        expect(config.encryption.keyFile).toBe("");
        config.install.edition = "percona";
        config.encryption.enabled = true;
        try {
            encryptionBlock(config);
            throw new Error("expected ENCRYPTION_KEYFILE_REQUIRED");
        } catch (err) {
            expect((err as MdbError).code).toBe("ENCRYPTION_KEYFILE_REQUIRED");
        }
    });

    it("round-trips through the JSON config", () => {
        const config = defaultConfig();
        config.install.edition = "percona";
        config.encryption.enabled = true;
        config.encryption.keyFile = "/var/lib/mdb/encryption.key";
        expect(parseConfig(formatConfig(config)).encryption.keyFile).toBe("/var/lib/mdb/encryption.key");
    });
});

describe("mdb encryption — the command group", () => {
    it("declares encryption with generate and show", () => {
        const program = createProgram("0.0.1");
        const encryption = program.commands.find((c) => c.name() === "encryption")!;
        expect(encryption).toBeDefined();
        expect(encryption.commands.map((c) => c.name())).toEqual(["generate", "show"]);
    });

    it("generate carries --path, --force and --dry-run", () => {
        const generate = createProgram("0.0.1")
            .commands.find((c) => c.name() === "encryption")!
            .commands.find((c) => c.name() === "generate")!;
        const flags = generate.options.map((o) => o.long);
        expect(flags).toEqual(expect.arrayContaining(["--path", "--force", "--dry-run", "--config"]));
    });

    it("generate writes the key at encryption.keyFile from the config", async () => {
        const keyFile = join(tmp, "cli-enc.key");
        const configFile = await perconaConfig("cli-enc.json", keyFile);
        const program = createProgram("0.0.1");
        program.exitOverride();
        await program.parseAsync(["bun", "mdb", "--config", configFile, "encryption", "generate"]);

        const state = await keyfileState(keyFile);
        expect(state.exists).toBe(true);
        expect(state.bytes).toBe(ENCRYPTION_KEY_CHARS);
        expect(state.mode).toBe("0600");
    });

    it("generate refuses an existing key without --force, and refuses the mongodb edition", async () => {
        const keyFile = join(tmp, "cli-enc-exists.key");
        const configFile = await perconaConfig("cli-enc-exists.json", keyFile);
        const program = createProgram("0.0.1");
        program.exitOverride();
        await program.parseAsync(["bun", "mdb", "--config", configFile, "encryption", "generate"]);

        await expect(
            program.parseAsync(["bun", "mdb", "--config", configFile, "encryption", "generate"]),
        ).rejects.toMatchObject({ code: "ENCRYPTION_KEY_EXISTS" });

        // the mongodb edition has no data-at-rest encryption
        const mongoConfig = defaultConfig();
        mongoConfig.encryption.keyFile = join(tmp, "never.key");
        const mongoFile = join(tmp, "cli-mongo.json");
        await writeFile(mongoFile, formatConfig(mongoConfig));
        await expect(
            program.parseAsync(["bun", "mdb", "--config", mongoFile, "encryption", "generate"]),
        ).rejects.toMatchObject({ code: "ENCRYPTION_EDITION" });
        expect((await keyfileState(join(tmp, "never.key"))).exists).toBe(false);
    });

    it("--dry-run prints the command and writes nothing", async () => {
        const keyFile = join(tmp, "cli-enc-dry.key");
        const configFile = await perconaConfig("cli-enc-dry.json", keyFile);
        const program = createProgram("0.0.1");
        program.exitOverride();
        await program.parseAsync(["bun", "mdb", "--config", configFile, "encryption", "generate", "--dry-run"]);
        expect((await keyfileState(keyFile)).exists).toBe(false);
    });
});
