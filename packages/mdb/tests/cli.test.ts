import { describe, it, expect } from "bun:test";
import { createProgram } from "../lib/cli";

describe("mdb CLI (commander)", () => {
    it("declares install, start, stop, restart, status, apply, uninstall, config, backup, secret, keyfile, encryption, tls, rs, user, deploy, logs, shell, doctor and completion", () => {
        const program = createProgram("0.0.1");
        expect(program.commands.map((command) => command.name())).toEqual([
            "install",
            "start",
            "stop",
            "restart",
            "status",
            "apply",
            "uninstall",
            "config",
            "backup",
            "secret",
            "keyfile",
            "encryption",
            "tls",
            "rs",
            "user",
            "deploy",
            "logs",
            "shell",
            "doctor",
            "completion",
        ]);
    });

    it("declares the backup sub-commands: run, restore, send, list, history, install, uninstall", () => {
        const program = createProgram("0.0.1");
        const backup = program.commands.find((c) => c.name() === "backup")!;
        expect(backup.commands.map((command) => command.name())).toEqual(["run", "restore", "send", "list", "history", "install", "uninstall"]);
    });

    it("config init takes --local and --force, config set/get exist", () => {
        const program = createProgram("0.0.1");
        const config = program.commands.find((c) => c.name() === "config")!;
        const init = config.commands.find((c) => c.name() === "init")!;
        expect(init.options.map((o) => o.long)).toEqual(expect.arrayContaining(["--config", "--local", "--force"]));
    });



    it("declares the tls sub-command: generate (with the advanced flags)", () => {
        const program = createProgram("0.0.1");
        const tls = program.commands.find((c) => c.name() === "tls")!;
        expect(tls.commands.map((command) => command.name())).toEqual(["generate"]);
        const generate = tls.commands.find((c) => c.name() === "generate")!;
        expect(generate.options.map((o) => o.long)).toEqual(
            expect.arrayContaining(["--dir", "--host", "--cn", "--days", "--client", "--force", "--dry-run", "--no-apply"]),
        );
    });

    it("declares the rs sub-commands: status, add, remove, stepdown", () => {
        const program = createProgram("0.0.1");
        const rs = program.commands.find((c) => c.name() === "rs")!;
        expect(rs.commands.map((command) => command.name())).toEqual(["status", "add", "remove", "stepdown"]);
        expect(rs.commands.find((c) => c.name() === "add")!.options.map((o) => o.long)).toContain("--force");
        expect(rs.commands.find((c) => c.name() === "stepdown")!.options.map((o) => o.long)).toContain("--seconds");
    });

    it("declares the user sub-commands: add, list, drop, grant", () => {
        const program = createProgram("0.0.1");
        const user = program.commands.find((c) => c.name() === "user")!;
        expect(user.commands.map((command) => command.name())).toEqual(["add", "list", "drop", "grant"]);
        const add = user.commands.find((c) => c.name() === "add")!;
        expect(add.options.map((o) => o.long)).toEqual(expect.arrayContaining(["--db", "--role", "--password"]));
    });

    it("status takes --no-ping, uninstall takes --purge", () => {
        const program = createProgram("0.0.1");
        const status = program.commands.find((c) => c.name() === "status")!;
        expect(status.options.map((o) => o.long)).toContain("--no-ping");
        expect(status.options.find((o) => o.long === "--no-ping")!.negate).toBe(true);
        const uninstall = program.commands.find((c) => c.name() === "uninstall")!;
        expect(uninstall.options.map((o) => o.long)).toContain("--purge");
    });

    it("config init takes an optional [dir] argument — a directory (config.json) or a .json path", () => {
        const program = createProgram("0.0.1");
        const config = program.commands.find((c) => c.name() === "config")!;
        const init = config.commands.find((c) => c.name() === "init")!;
        expect(init.registeredArguments.map((a) => a.name())).toEqual(["dir"]);
        expect(init.registeredArguments[0]!.required).toBe(false);
    });

    it("declares the config sub-commands: path, validate, init, schema, show, get, set", () => {
        const program = createProgram("0.0.1");
        const config = program.commands.find((c) => c.name() === "config")!;
        expect(config.commands.map((command) => command.name())).toEqual(["path", "validate", "init", "schema", "show", "get", "set"]);
    });

    it("install takes --version and --dry-run; --config is a global option", () => {
        const program = createProgram("0.0.1");
        const install = program.commands.find((c) => c.name() === "install")!;
        expect(install.options.map((o) => o.long)).toContain("--version");
        expect(install.options.map((o) => o.long)).toContain("--dry-run");
        expect(program.options.map((o) => o.long)).toContain("--config");
    });

    it("exposes the mdb version (-V/--version)", () => {
        expect(createProgram("0.0.1").version()).toBe("0.0.1");
    });

    it("`install --version 7` is the MongoDB option — refused, not the mdb version printed", async () => {
        const program = createProgram("0.9.9");
        program.exitOverride();
        await expect(
            program.parseAsync(["bun", "mdb", "install", "--version", "7", "--dry-run"]),
        ).rejects.toMatchObject({ code: "VERSION_UNSUPPORTED" });
    });
});
