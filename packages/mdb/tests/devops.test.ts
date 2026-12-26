import { describe, it, expect, afterAll } from "bun:test";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultConfig, type MdbConfig } from "../lib/config";
import { MdbError } from "../lib/errors";
import { configPathInfo, globalConfigPath } from "../lib/config";
import { formatIssues, validateConfig } from "../lib/validate";
import { applySummary, runApply } from "../lib/apply";
import { mongodConf, MONGOD_CONF_PATH } from "../lib/mongodConf";
import { waitForPing } from "../lib/status";
import { completionScript, parseCompletionShell } from "../lib/completion";
import { logsCommand } from "../lib/logs";
import type { DoctorExec } from "../lib/doctor";

const dir = await mkdtemp(join(tmpdir(), "mdb-devops-"));
afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
});

describe("mdb config validate — every rule, no sudo", () => {
    const codes = (config: MdbConfig) => validateConfig(config).map((i) => i.code);

    it("the default config is valid", () => {
        expect(validateConfig(defaultConfig())).toEqual([]);
        expect(formatIssues([])).toBe("✓ config is valid");
    });

    it("reports the cross-field errors: TLS, FIPS, replica set, firewall, log rotation", () => {
        const config = defaultConfig();
        config.tls.mode = "requireTLS"; // no certificate, not auto
        config.firewall.enabled = true; // no CIDR
        config.replicaSet.name = "rs0"; // no keyFile, auth.db admin is fine
        config.mongod.logRotate = "reopen";
        config.mongod.logAppend = false;
        const found = codes(config);
        expect(found).toContain("TLS_CERT_REQUIRED");
        expect(found).toContain("FIREWALL_ALLOW_REQUIRED");
        expect(found).toContain("REPLICA_KEY_REQUIRED");
        expect(found).toContain("LOG_ROTATE_APPEND_REQUIRED");
        // several issues at once, not just the first
        expect(found.length).toBeGreaterThanOrEqual(4);
        expect(validateConfig(config).every((issue) => typeof issue.message === "string" && issue.message.length > 10)).toBe(true);
    });

    it("tls.generate = auto without a mode → TLS_MODE_REQUIRED; auto + requireTLS → valid", () => {
        const config = defaultConfig();
        config.tls.generate = "auto";
        expect(codes(config)).toContain("TLS_MODE_REQUIRED");
        config.tls.mode = "requireTLS";
        expect(validateConfig(config)).toEqual([]);
    });

    it("FIPS on the mongodb edition → PSMDB_EDITION; percona without TLS → FIPS_TLS_REQUIRED", () => {
        const mongodb = defaultConfig();
        mongodb.tls.fipsMode = true;
        mongodb.tls.mode = "requireTLS";
        mongodb.tls.certificateKeyFile = "/etc/ssl/mongo.pem";
        expect(codes(mongodb)).toContain("PSMDB_EDITION");

        const percona = defaultConfig();
        percona.install.edition = "percona";
        percona.tls.fipsMode = true;
        expect(codes(percona)).toContain("FIPS_TLS_REQUIRED");
    });

    it("replica set with auth.db ≠ admin → REPLICA_AUTH_DB", () => {
        const config = defaultConfig();
        config.replicaSet.name = "rs0";
        config.replicaSet.keyFile = "/etc/mongodb/keyfile";
        config.auth.db = "appdb";
        expect(codes(config)).toContain("REPLICA_AUTH_DB");
    });

    it("[psmdb] features on the mongodb edition → PSMDB_EDITION; a setParameter collision → SETPARAMETER_CONFLICT", () => {
        const config = defaultConfig();
        config.awsIam.enabled = true;
        expect(codes(config)).toContain("PSMDB_EDITION");

        const percona = defaultConfig();
        percona.install.edition = "percona";
        percona.awsIam.enabled = true;
        percona.mongod.setParameter = { authenticationMechanisms: "MONGODB-AWS" };
        expect(codes(percona)).toContain("SETPARAMETER_CONFLICT");
    });

    it("formatIssues prints one line per issue with its code", () => {
        const config = defaultConfig();
        config.firewall.enabled = true;
        const text = formatIssues(validateConfig(config));
        expect(text).toContain("✗");
        expect(text).toContain("[FIREWALL_ALLOW_REQUIRED]");
    });
});

describe("mdb config path — the origin, not just the path", () => {
    it("override → env → project → xdg, with the global path and whether it exists", async () => {
        const beforeXdg = process.env.XDG_CONFIG_HOME;
        const beforeCwd = process.cwd();
        delete process.env.MDB_CONFIG;
        process.env.XDG_CONFIG_HOME = join(dir, "xdg");
        try {
            const info = configPathInfo();
            expect(info.source).toBe("xdg");
            expect(info.path).toBe(join(dir, "xdg", "mdb", "config.json"));
            expect(info.globalExists).toBe(false);
            expect(globalConfigPath()).toBe(info.global);

            expect(configPathInfo("/tmp/x.json")).toMatchObject({ path: "/tmp/x.json", source: "override" });

            process.env.MDB_CONFIG = "/tmp/env.json";
            expect(configPathInfo()).toMatchObject({ path: "/tmp/env.json", source: "env" });
            delete process.env.MDB_CONFIG;

            const project = join(dir, "repo", "sub");
            await mkdir(project, { recursive: true });
            await Bun.write(join(dir, "repo", "config.json"), "{}");
            process.chdir(project);
            const fromProject = configPathInfo();
            expect(fromProject.source).toBe("project");
            expect(fromProject.path).toBe(join(dir, "repo", "config.json"));
            expect(fromProject.projectDir).toBe(join(dir, "repo"));
        } finally {
            process.chdir(beforeCwd);
            delete process.env.MDB_CONFIG;
            if (beforeXdg === undefined) delete process.env.XDG_CONFIG_HOME;
            else process.env.XDG_CONFIG_HOME = beforeXdg;
        }
    });
});

describe("mdb apply — converge mongod.conf + service", () => {
    /** A fake exec backed by a mutable "disk". */
    function fakeHost(initial: { conf: string | null; active: boolean }) {
        const state = { ...initial };
        const calls: string[] = [];
        const exec: DoctorExec = async (command) => {
            calls.push(command);
            if (command.startsWith("sudo cat ")) {
                return state.conf === null ? { code: 1, out: "cat: No such file" } : { code: 0, out: state.conf };
            }
            if (command.startsWith("systemctl is-active")) return { code: 0, out: state.active ? "active\n" : "inactive\n" };
            if (command.includes("sudo tee /etc/mongod.conf")) {
                const m = /<<'EOF'\n([\s\S]*)\nEOF$/.exec(command);
                state.conf = m ? m[1]! : "";
                return { code: 0, out: "" };
            }
            if (command.startsWith("sudo systemctl restart")) {
                state.active = true;
                return { code: 0, out: "" };
            }
            if (command.startsWith("sudo systemctl start")) {
                state.active = true;
                return { code: 0, out: "" };
            }
            return { code: 0, out: "" };
        };
        return { state, calls, exec };
    }

    it("writes and restarts when the file differs", async () => {
        const config = defaultConfig();
        const host = fakeHost({ conf: "systemLog:\n  destination: file\n", active: true });
        const result = await runApply(config, { exec: host.exec });
        expect(result.ok).toBe(true);
        expect(result.changed).toBe(true);
        expect(result.actions.map((a) => `${a.id}:${a.status}`)).toEqual(["mongod-conf:done", "service:done"]);
        expect(host.state.conf).toBe(mongodConf(config).trim());
        expect(host.calls.some((c) => c.startsWith("sudo systemctl restart mongod"))).toBe(true);
        expect(applySummary(result)).toContain("apply: converged");
    });

    it("is a no-op when the file is already up to date and the service is active", async () => {
        const config = defaultConfig();
        const host = fakeHost({ conf: mongodConf(config), active: true });
        const result = await runApply(config, { exec: host.exec });
        expect(result.ok).toBe(true);
        expect(result.changed).toBe(false);
        expect(result.actions.map((a) => a.status)).toEqual(["unchanged", "unchanged"]);
        expect(host.calls.some((c) => c.includes("sudo tee") || c.includes("systemctl restart"))).toBe(false);
        expect(applySummary(result)).toContain("nothing to do");
    });

    it("creates a missing /etc/mongod.conf and starts a stopped service", async () => {
        const config = defaultConfig();
        const host = fakeHost({ conf: null, active: false });
        const result = await runApply(config, { exec: host.exec });
        expect(result.changed).toBe(true);
        expect(result.actions[0]!.title).toContain("created");
        expect(host.calls.some((c) => c.startsWith("sudo systemctl restart"))).toBe(true);
    });

    it("starts the service when the file is unchanged but mongod is down", async () => {
        const config = defaultConfig();
        const host = fakeHost({ conf: mongodConf(config), active: false });
        const result = await runApply(config, { exec: host.exec });
        expect(result.changed).toBe(false);
        expect(result.actions[1]!.title).toContain("started");
        expect(host.calls.some((c) => c.startsWith("sudo systemctl start mongod"))).toBe(true);
        expect(host.calls.some((c) => c.startsWith("sudo systemctl restart"))).toBe(false);
    });

    it("--dry-run reports the pending change and runs nothing that writes", async () => {
        const config = defaultConfig();
        const host = fakeHost({ conf: "old", active: true });
        const result = await runApply(config, { exec: host.exec, dryRun: true });
        expect(result.changed).toBe(true);
        expect(result.actions.map((a) => a.status)).toEqual(["planned", "planned"]);
        expect(host.state.conf).toBe("old");
        expect(host.calls.some((c) => c.includes("sudo tee") || c.includes("systemctl restart"))).toBe(false);
        expect(applySummary(result, true)).toContain("changes pending");
    });

    it("a failed write marks the run as failed", async () => {
        const config = defaultConfig();
        const exec: DoctorExec = async (command) => {
            if (command.startsWith("sudo cat ")) return { code: 0, out: "old" };
            if (command.includes("sudo tee")) return { code: 1, out: "permission denied" };
            return { code: 0, out: "active\n" };
        };
        const result = await runApply(config, { exec });
        expect(result.ok).toBe(false);
        expect(result.actions[0]!.status).toBe("failed");
        expect(applySummary(result)).toContain("apply: FAILED");
    });
});

describe("mdb status --wait — readiness polling", () => {
    it("retries until the ping answers", async () => {
        let calls = 0;
        const exec: DoctorExec = async () => {
            calls++;
            return calls < 3 ? { code: 1, out: "connection refused" } : { code: 0, out: "1\n" };
        };
        const result = await waitForPing(defaultConfig(), { exec, timeoutSeconds: 5, intervalMs: 1 });
        expect(result.state).toBe("ok");
        expect(calls).toBe(3);
    });

    it("gives up after the deadline and returns the last failure", async () => {
        let calls = 0;
        const exec: DoctorExec = async () => {
            calls++;
            return { code: 1, out: "connection refused" };
        };
        const result = await waitForPing(defaultConfig(), { exec, timeoutSeconds: 0, intervalMs: 1 });
        expect(result.state).toBe("fail");
        expect(calls).toBe(1);
    });

    it("stops immediately on a skipped ping (no password / mongosh missing)", async () => {
        const config = defaultConfig();
        config.auth.enabled = true; // no password → skipped
        let calls = 0;
        const result = await waitForPing(config, {
            exec: async () => {
                calls++;
                return { code: 0, out: "1" };
            },
            timeoutSeconds: 5,
            intervalMs: 1,
        });
        expect(result.state).toBe("skipped");
        expect(calls).toBe(0);
    });
});

describe("mdb completion — bash / zsh / fish", () => {
    const tree = [
        { name: "install", subcommands: [] },
        { name: "config", subcommands: ["path", "validate", "init", "show", "get", "set"] },
        { name: "backup", subcommands: ["run", "restore", "list"] },
    ];

    it("bash script completes the commands at level 1 and the sub-commands per command", () => {
        const script = completionScript("bash", tree);
        expect(script).toContain("complete -F _mdb_completions mdb");
        expect(script).toContain("install");
        expect(script).toContain('config)\n      COMPREPLY=( $(compgen -W "path validate init show get set"');
        expect(script).not.toContain("install)\n");
    });

    it("zsh script starts with #compdef mdb and maps sub-commands", () => {
        const script = completionScript("zsh", tree);
        expect(script.startsWith("#compdef mdb")).toBe(true);
        expect(script).toContain("compdef _mdb mdb");
        expect(script).toContain("config) _values 'subcommand' path validate init show get set ;;");
    });

    it("fish script has one complete line per command and sub-command", () => {
        const script = completionScript("fish", tree);
        expect(script).toContain('complete -c mdb -n "__fish_use_subcommand" -a "install"');
        expect(script).toContain('complete -c mdb -n "__fish_seen_subcommand_from config" -a "validate"');
    });

    it("refuses an unknown shell with a clear code", () => {
        expect(parseCompletionShell("bash")).toBe("bash");
        try {
            parseCompletionShell("powershell");
            throw new Error("expected an MdbError");
        } catch (err) {
            expect(err).toBeInstanceOf(MdbError);
            expect((err as MdbError).code).toBe("COMPLETION_SHELL_INVALID");
        }
    });
});

describe("mdb logs — --since and --grep", () => {
    it("--since goes to journalctl --since", () => {
        const cmd = logsCommand(defaultConfig(), { journal: true, since: "1h" });
        expect(cmd).toBe("sudo journalctl -u mongod -n 200 --no-pager --since '1h'");
        expect(logsCommand(defaultConfig(), { journal: true, since: "2026-12-24 10:00", follow: true })).toContain("-f --since '2026-12-24 10:00'");
    });

    it("--since without --journal is refused", () => {
        try {
            logsCommand(defaultConfig(), { since: "1h" });
            throw new Error("expected LOGS_SINCE_JOURNAL");
        } catch (err) {
            expect(err).toBeInstanceOf(MdbError);
            expect((err as MdbError).code).toBe("LOGS_SINCE_JOURNAL");
        }
    });

    it("--grep pipes through grep -E (line-buffered with --follow)", () => {
        expect(logsCommand(defaultConfig(), { grep: "error" })).toBe(
            "sudo tail -n 200 '/var/log/mongodb/mongod.log' | grep -E 'error'",
        );
        expect(logsCommand(defaultConfig(), { follow: true, grep: "error|fatal" })).toBe(
            "sudo tail -n 200 -f '/var/log/mongodb/mongod.log' | grep --line-buffered -E 'error|fatal'",
        );
        expect(logsCommand(defaultConfig(), { journal: true, grep: "conn" })).toContain("| grep -E 'conn'");
    });

    it("an empty --grep pattern is refused", () => {
        expect(() => logsCommand(defaultConfig(), { grep: "  " })).toThrow(MdbError);
    });
});
