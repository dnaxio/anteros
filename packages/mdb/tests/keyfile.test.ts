import { afterAll, describe, it, expect } from "bun:test";
import { chmod, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultConfig } from "../lib/config";
import { MdbError } from "../lib/errors";
import {
    KEYFILE_BYTES,
    KEYFILE_CHARS,
    assertKeyfilePath,
    generateKeyfileContent,
    keyfileState,
    keyfileSudoCommand,
    writeKeyfile,
} from "../lib/keyfile";
import { createProgram } from "../lib/cli";

const tmp = await mkdtemp(join(tmpdir(), "mdb-keyfile-"));
afterAll(async () => {
    await rm(tmp, { recursive: true, force: true });
});

describe("keyfile content — in-process generation", () => {
    it("756 random bytes, base64 → 1008 characters", () => {
        const content = generateKeyfileContent();
        expect(content).toHaveLength(KEYFILE_CHARS);
        expect(Buffer.from(content, "base64")).toHaveLength(KEYFILE_BYTES);
        expect(content).toMatch(/^[A-Za-z0-9+/]+=*$/);
    });

    it("every call produces a different key", () => {
        expect(generateKeyfileContent()).not.toBe(generateKeyfileContent());
    });
});

describe("keyfile path validation", () => {
    it("accepts an absolute path and refuses anything shell-ish", () => {
        expect(assertKeyfilePath("/etc/mongodb/keyfile")).toBe("/etc/mongodb/keyfile");
        expect(assertKeyfilePath("/etc/mongodb/keyfile/")).toBe("/etc/mongodb/keyfile");
        for (const bad of ["relative/keyfile", "/etc/mongodb/keyfile; rm -rf /", "/etc/../keyfile", "/", "", "  "]) {
            expect(() => assertKeyfilePath(bad)).toThrow(MdbError);
        }
    });
});

describe("keyfileSudoCommand", () => {
    it("creates the dir owned by mongodb, writes through a heredoc, chmod 400, chown mongodb", () => {
        const cmd = keyfileSudoCommand("/etc/mongodb/keyfile", "QUJD", false);
        expect(cmd).toContain("sudo install -d -o mongodb -g mongodb -m 700 '/etc/mongodb'");
        expect(cmd).toContain("sudo sh -c");
        expect(cmd).toContain("already exists — use --force to overwrite");
        expect(cmd).toContain("exit 17");
        expect(cmd).toContain("<<'EOF'\nQUJD\nEOF");
        expect(cmd).toContain("sudo chmod 400 '/etc/mongodb/keyfile'");
        expect(cmd).toContain("sudo chown mongodb:mongodb '/etc/mongodb/keyfile'");
    });

    it("`force` flips the guard flag to 1", () => {
        expect(keyfileSudoCommand("/etc/mongodb/keyfile", "QUJD", true)).toContain("'1'");
        expect(keyfileSudoCommand("/etc/mongodb/keyfile", "QUJD", false)).toContain("'0'");
    });
});

describe("writeKeyfile", () => {
    it("writes locally when the directory is writable: content + mode 400", async () => {
        const file = join(tmp, "local.keyfile");
        const content = generateKeyfileContent();
        const result = await writeKeyfile(file, { content });
        expect(result).toEqual({ path: file, chars: KEYFILE_CHARS, mode: "local" });

        const written = await Bun.file(file).text();
        expect(written).toBe(content);
        expect(Buffer.from(written, "base64")).toHaveLength(KEYFILE_BYTES);
        expect((await stat(file)).mode & 0o777).toBe(0o400);
    });

    it("refuses an existing file without `force`, overwrites with it", async () => {
        const file = join(tmp, "existing.keyfile");
        await writeFile(file, generateKeyfileContent(), { mode: 0o600 });
        await expect(writeKeyfile(file, {})).rejects.toThrow(/already exists/);
        try {
            await writeKeyfile(file, {});
        } catch (err: any) {
            expect(err.code).toBe("KEYFILE_EXISTS");
        }

        const replacement = generateKeyfileContent();
        await writeKeyfile(file, { content: replacement, force: true });
        expect(await Bun.file(file).text()).toBe(replacement);
    });

    it("falls back to sudo when the directory is not writable", async () => {
        const locked = join(tmp, "locked");
        await Bun.write(join(locked, ".keep"), "");
        await chmod(locked, 0o500);
        try {
            let seen = "";
            const result = await writeKeyfile(join(locked, "keyfile"), {
                content: "QUJD",
                sudo: async (command) => {
                    seen = command;
                    return 0;
                },
            });
            expect(result.mode).toBe("sudo");
            expect(seen).toContain("sudo sh -c");
            expect(seen).toContain(join(locked, "keyfile"));
            expect(seen).toContain("QUJD");
        } finally {
            await chmod(locked, 0o700);
        }
    });

    it("a sudo exit 17 becomes KEYFILE_EXISTS; another code KEYFILE_WRITE_FAILED", async () => {
        const locked = join(tmp, "locked2");
        await Bun.write(join(locked, ".keep"), "");
        await chmod(locked, 0o500);
        try {
            try {
                await writeKeyfile(join(locked, "keyfile"), { sudo: async () => 17 });
                throw new Error("should have thrown");
            } catch (err: any) {
                expect(err.code).toBe("KEYFILE_EXISTS");
            }
            try {
                await writeKeyfile(join(locked, "keyfile"), { sudo: async () => 1 });
                throw new Error("should have thrown");
            } catch (err: any) {
                expect(err.code).toBe("KEYFILE_WRITE_FAILED");
            }
            try {
                await writeKeyfile(join(locked, "keyfile"), {});
                throw new Error("should have thrown");
            } catch (err: any) {
                expect(err.code).toBe("KEYFILE_SUDO_REQUIRED");
            }
        } finally {
            await chmod(locked, 0o700);
        }
    });
});

describe("keyfileState", () => {
    it("reports existence, size and mode; ENOENT is `not exists`", async () => {
        const file = join(tmp, "state.keyfile");
        expect(await keyfileState(file)).toEqual({ path: file, exists: false, readable: true, bytes: null, mode: null });

        await writeFile(file, "QUJD", { mode: 0o600 });
        await chmod(file, 0o400);
        expect(await keyfileState(file)).toEqual({ path: file, exists: true, readable: true, bytes: 4, mode: "0400" });
    });
});

describe("mdb keyfile — the command group", () => {
    it("declares keyfile with generate and show", () => {
        const program = createProgram("0.0.1");
        const keyfile = program.commands.find((c) => c.name() === "keyfile")!;
        expect(keyfile).toBeDefined();
        expect(keyfile.commands.map((c) => c.name())).toEqual(["generate", "show"]);
        expect(program.commands.map((c) => c.name())).toContain("keyfile");
    });

    it("generate carries --path, --force and --dry-run", () => {
        const program = createProgram("0.0.1");
        const generate = program.commands.find((c) => c.name() === "keyfile")!.commands.find((c) => c.name() === "generate")!;
        const flags = generate.options.map((o) => o.long);
        expect(flags).toEqual(expect.arrayContaining(["--path", "--force", "--dry-run", "--config"]));
    });
});
