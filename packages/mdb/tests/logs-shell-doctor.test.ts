import { describe, it, expect } from "bun:test";
import { defaultConfig } from "../lib/config";
import { MdbError } from "../lib/errors";
import { DEFAULT_LOG_LINES, logsCommand } from "../lib/logs";
import { pingCommand, shellCommand, shellHost } from "../lib/shell";
import { MIN_FREE_KB, doctorOk, runDoctor, type DoctorExec, type ExecResult } from "../lib/doctor";
import { parseOsRelease, platformFrom } from "../lib/detect";

const DEBIAN = platformFrom(parseOsRelease("ID=debian\nVERSION_CODENAME=bookworm\n"), "x64");

describe("mdb logs — the command", () => {
    it("tails mongod.log with 200 lines by default", () => {
        expect(DEFAULT_LOG_LINES).toBe(200);
        expect(logsCommand(defaultConfig())).toBe("sudo tail -n 200 '/var/log/mongodb/mongod.log'");
    });

    it("honours --lines and --follow", () => {
        const config = defaultConfig();
        expect(logsCommand(config, { lines: 50 })).toBe("sudo tail -n 50 '/var/log/mongodb/mongod.log'");
        expect(logsCommand(config, { lines: 50, follow: true })).toBe("sudo tail -n 50 -f '/var/log/mongodb/mongod.log'");
    });

    it("uses the configured log path and rejects a bad line count", () => {
        const config = defaultConfig();
        config.mongod.logpath = "/srv/logs/mongo.log";
        expect(logsCommand(config)).toContain("'/srv/logs/mongo.log'");
        expect(() => logsCommand(config, { lines: 0 })).toThrow(MdbError);
        expect(() => logsCommand(config, { lines: 1.5 })).toThrow(MdbError);
    });

    it("--journal reads journalctl of the unit", () => {
        const config = defaultConfig();
        expect(logsCommand(config, { journal: true })).toBe("sudo journalctl -u mongod -n 200 --no-pager");
        expect(logsCommand(config, { journal: true, follow: true, lines: 10 })).toBe(
            "sudo journalctl -u mongod -n 10 --no-pager -f",
        );
        config.service.name = "mongo-rs";
        expect(logsCommand(config, { journal: true })).toContain("-u mongo-rs");
    });
});

describe("mdb shell — the mongosh command", () => {
    it("connects to the local server without credentials when auth is disabled", () => {
        expect(shellCommand(defaultConfig())).toBe("mongosh --host 127.0.0.1 --port 27017");
    });

    it("adds --username and --authenticationDatabase when auth is enabled, without --password", () => {
        const config = defaultConfig();
        config.auth.enabled = true;
        config.auth.username = "mdb_admin";
        config.auth.db = "admin";
        const cmd = shellCommand(config);
        expect(cmd).toBe("mongosh --host 127.0.0.1 --port 27017 --username 'mdb_admin' --authenticationDatabase 'admin'");
        expect(cmd).not.toContain("--password");
    });

    it("--password (explicit) passes the configured password", () => {
        const config = defaultConfig();
        config.auth.enabled = true;
        config.auth.password = "s3cret'pwd";
        const cmd = shellCommand(config, { password: "s3cret'pwd" });
        expect(cmd).toContain("--password 's3cret'\\''pwd'");
    });

    it("--eval runs one command and exits", () => {
        expect(shellCommand(defaultConfig(), { eval: "db.stats()" })).toBe(
            "mongosh --host 127.0.0.1 --port 27017 --eval 'db.stats()'",
        );
    });

    it("uses the configured port, a username override and an authDb override", () => {
        const config = defaultConfig();
        config.mongod.port = 27018;
        const cmd = shellCommand(config, { username: "ops", authDb: "ops" });
        expect(cmd).toContain("--port 27018");
        expect(cmd).toContain("--username 'ops'");
        expect(cmd).toContain("--authenticationDatabase 'ops'");
    });

    it("host: 0.0.0.0 → 127.0.0.1, a bind list → the first entry, IPv6 bracketed", () => {
        const config = defaultConfig();
        config.mongod.bind_ip = "0.0.0.0";
        expect(shellHost(config)).toBe("127.0.0.1");
        config.mongod.bind_ip = "10.0.0.5,127.0.0.1";
        expect(shellHost(config)).toBe("10.0.0.5");
        config.mongod.bind_ip = "2001:db8::1";
        expect(shellHost(config)).toBe("[2001:db8::1]");
    });

    it("pingCommand evaluates admin ping", () => {
        const cmd = pingCommand(defaultConfig());
        expect(cmd).toContain("--eval");
        expect(cmd).toContain("ping: 1");
    });
});

const HEALTHY: Array<[string, ExecResult]> = [
    ["ps -p 1", { code: 0, out: "systemd\n" }],
    ["command -v apt-get", { code: 0, out: "" }],
    ["sudo -n true", { code: 0, out: "" }],
    ["ss -ltnH", { code: 1, out: "" }], // port free
    ["df -Pk", { code: 0, out: "Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/sda1 100000000 1000000 99000000 2% /var" }],
    ["test -d", { code: 0, out: "" }],
    ["command -v mongosh", { code: 0, out: "/usr/bin/mongosh\n" }],
];

/** A fake `exec` — the overrides first, then the healthy defaults, then success with empty output. */
function fakeExec(overrides: Array<[string, ExecResult]> = []): DoctorExec {
    const map = [...overrides, ...HEALTHY];
    return async (command) => {
        for (const [needle, result] of map) if (command.includes(needle)) return result;
        return { code: 0, out: "" };
    };
}

describe("mdb doctor — the checks", () => {
    it("a healthy server: every check ok", async () => {
        const results = await runDoctor(defaultConfig(), { exec: fakeExec(HEALTHY), platform: DEBIAN });
        expect(results.map((r) => r.id)).toEqual(["os", "systemd", "apt", "sudo", "port", "disk", "dbpath", "mongosh"]);
        expect(results.every((r) => r.status === "ok")).toBe(true);
        expect(results[0]!.detail).toBe("debian bookworm (amd64)");
        expect(doctorOk(results)).toBe(true);
    });

    it("unsupported OS → fail on os, doctorOk false", async () => {
        const err = new Error("Unsupported OS 'fedora' — mdb supports Debian and Ubuntu");
        const results = await runDoctor(defaultConfig(), { exec: fakeExec(HEALTHY), platform: err });
        const os = results.find((r) => r.id === "os")!;
        expect(os.status).toBe("fail");
        expect(os.detail).toContain("Unsupported OS");
        expect(doctorOk(results)).toBe(false);
    });

    it("no systemd as pid 1 → fail", async () => {
        const results = await runDoctor(defaultConfig(), {
            exec: fakeExec([["ps -p 1", { code: 0, out: "init\n" }]]),
            platform: DEBIAN,
        });
        const systemd = results.find((r) => r.id === "systemd")!;
        expect(systemd.status).toBe("fail");
        expect(systemd.detail).toContain("init");
    });

    it("sudo asking for a password → warn (not a failure)", async () => {
        const results = await runDoctor(defaultConfig(), {
            exec: fakeExec([["sudo -n true", { code: 1, out: "sudo: a password is required" }]]),
            platform: DEBIAN,
        });
        expect(results.find((r) => r.id === "sudo")!.status).toBe("warn");
        expect(doctorOk(results)).toBe(true);
    });

    it("port busy by another process → warn; busy by our own mongod → ok", async () => {
        const busy = await runDoctor(defaultConfig(), {
            exec: fakeExec([
                ["ss -ltnH", { code: 0, out: "0.0.0.0:27017\n" }],
                ["systemctl is-active", { code: 3, out: "inactive\n" }],
            ]),
            platform: DEBIAN,
        });
        expect(busy.find((r) => r.id === "port")!.status).toBe("warn");
        expect(busy.find((r) => r.id === "port")!.detail).toContain("another process");

        const ours = await runDoctor(defaultConfig(), {
            exec: fakeExec([
                ["ss -ltnH", { code: 0, out: "0.0.0.0:27017\n" }],
                ["systemctl is-active", { code: 0, out: "active\n" }],
            ]),
            platform: DEBIAN,
        });
        expect(ours.find((r) => r.id === "port")!.status).toBe("ok");
    });

    it("low disk space → warn, unreadable df → warn", async () => {
        const lowKb = MIN_FREE_KB - 100;
        const low = await runDoctor(defaultConfig(), {
            exec: fakeExec([["df -Pk", { code: 0, out: `Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/sda1 1000 10 ${lowKb} 90% /` }]]),
            platform: DEBIAN,
        });
        expect(low.find((r) => r.id === "disk")!.status).toBe("warn");
        expect(low.find((r) => r.id === "disk")!.detail).toContain("GiB free");

        const bad = await runDoctor(defaultConfig(), {
            exec: fakeExec([["df -Pk", { code: 1, out: "nope" }]]),
            platform: DEBIAN,
        });
        expect(bad.find((r) => r.id === "disk")!.status).toBe("warn");
    });

    it("missing data directory and mongosh → warnings, not failures", async () => {
        const results = await runDoctor(defaultConfig(), {
            exec: fakeExec([
                ["test -d", { code: 1, out: "" }],
                ["command -v mongosh", { code: 1, out: "" }],
            ]),
            platform: DEBIAN,
        });
        expect(results.find((r) => r.id === "dbpath")!.status).toBe("warn");
        expect(results.find((r) => r.id === "dbpath")!.detail).toContain("does not exist yet");
        expect(results.find((r) => r.id === "mongosh")!.status).toBe("warn");
        expect(doctorOk(results)).toBe(true);
    });

    it("apt-get missing → fail", async () => {
        const results = await runDoctor(defaultConfig(), {
            exec: fakeExec([["command -v apt-get", { code: 1, out: "" }]]),
            platform: DEBIAN,
        });
        expect(results.find((r) => r.id === "apt")!.status).toBe("fail");
    });

    it("the port check queries the configured port and the disk check the configured dbpath", async () => {
        const commands: string[] = [];
        const config = defaultConfig();
        config.mongod.port = 27018;
        config.mongod.dbpath = "/data/mongo";
        await runDoctor(config, {
            platform: DEBIAN,
            exec: async (command) => {
                commands.push(command);
                for (const [needle, result] of HEALTHY) if (command.includes(needle)) return result;
                return { code: 0, out: "" };
            },
        });
        expect(commands.some((c) => c.includes("[:.]27018$"))).toBe(true);
        expect(commands.some((c) => c.includes("df -Pk '/data/mongo'"))).toBe(true);
        expect(commands.some((c) => c.includes("test -d '/data/mongo'"))).toBe(true);
    });
});
