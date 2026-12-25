import { describe, it, expect } from "bun:test";
import { defaultConfig, type MdbConfig } from "../lib/config";
import { uninstallKept, uninstallPlan } from "../lib/install";
import { parseMongoVersion } from "../lib/versions";

function fullConfig(): MdbConfig {
    const config = defaultConfig();
    config.replicaSet.keyFile = "/etc/mongodb/keyfile";
    config.encryption.enabled = true;
    config.encryption.type = "keyfile";
    config.encryption.keyFile = "/etc/mongod-keyfile";
    config.backup.enabled = true;
    config.backup.directory = "/var/backups/mdb";
    config.state.path = "/tmp/mdb-journal-test/mdb.duckdb";
    return config;
}

describe("mdb uninstall — complete removal", () => {
    it("without --purge: packages, repo and data go — no purge-* step", () => {
        const config = fullConfig();
        const plan = uninstallPlan({
            version: parseMongoVersion("8.0"),
            dbpath: "/data/db",
            edition: "mongodb",
            config,
        });
        const ids = plan.map((s) => s.id);
        expect(ids).toEqual(["backup-timer-off", "backup-units-rm", "stop", "purge", "repo", "data"]);
        expect(ids.some((id) => id.startsWith("purge-"))).toBe(false);
        // nothing in the default plan touches /etc/mdb, the keyfiles or the journal
        const all = plan.map((s) => s.command).join("\n");
        expect(all).not.toContain("/etc/mdb");
        expect(all).not.toContain("/etc/mongodb/keyfile");
        expect(all).not.toContain("mdb.duckdb");
        expect(all).not.toContain("/var/backups/mdb");
    });

    it("--purge adds the config dir, the keyfiles, the journal, the archives and /etc/default/mongod", () => {
        const config = fullConfig();
        config.psmdb.kerberosKeytab = "/etc/krb5.keytab";
        const plan = uninstallPlan({
            version: parseMongoVersion("8.0"),
            dbpath: "/data/db",
            edition: "percona",
            config,
            purge: true,
        });
        const ids = plan.map((s) => s.id);
        expect(ids).toEqual(expect.arrayContaining(["purge-config", "purge-keyfiles", "purge-journal", "purge-backup", "purge-default"]));
        const byId = Object.fromEntries(plan.map((s) => [s.id, s]));
        expect(byId["purge-config"]!.command).toBe("sudo rm -rf /etc/mdb");
        expect(byId["purge-keyfiles"]!.command).toBe("sudo rm -f '/etc/mongodb/keyfile' '/etc/mongod-keyfile'");
        expect(byId["purge-journal"]!.command).toBe("rm -f '/tmp/mdb-journal-test/mdb.duckdb' '/tmp/mdb-journal-test/mdb.duckdb.wal'");
        expect(byId["purge-backup"]!.command).toBe("sudo rm -rf '/var/backups/mdb'");
        expect(byId["purge-default"]!.command).toContain("/etc/default/mongod");
        expect(byId["purge-default"]!.command).toContain("/etc/krb5.keytab");
    });

    it("--purge on a minimal config: no keyfile / default steps, the archive dir still goes", () => {
        const config = defaultConfig();
        config.state.path = "/tmp/mdb-journal-test/mdb.duckdb";
        const plan = uninstallPlan({ version: parseMongoVersion("8.0"), dbpath: "/data/db", config, purge: true });
        const ids = plan.map((s) => s.id);
        expect(ids).toContain("purge-config");
        expect(ids).toContain("purge-journal");
        expect(ids).toContain("purge-backup");
        expect(plan.find((s) => s.id === "purge-backup")!.command).toBe("sudo rm -rf '/var/backups/mdb'");
        expect(ids).not.toContain("purge-keyfiles");
        expect(ids).not.toContain("purge-default");
    });

    it("uninstallKept lists what stays on disk without --purge", () => {
        const config = fullConfig();
        const kept = uninstallKept(config);
        expect(kept).toEqual([
            { label: "backup archives", path: "/var/backups/mdb" },
            { label: "journal", path: "/tmp/mdb-journal-test/mdb.duckdb" },
            { label: "replica set keyfile", path: "/etc/mongodb/keyfile" },
            { label: "encryption keyfile", path: "/etc/mongod-keyfile" },
        ]);
        expect(uninstallKept(defaultConfig()).map((k) => k.label)).toEqual(["journal"]);
        expect(uninstallKept(undefined)).toEqual([]);
    });

    it("percona: the telemetry agent and percona-release are removed", () => {
        const plan = uninstallPlan({ version: parseMongoVersion("8.0", "percona"), dbpath: "/data/db" });
        const byId = Object.fromEntries(plan.map((s) => [s.id, s]));
        expect(byId["telemetry"]!.command).toContain("systemctl disable --now percona-telemetry-agent");
        expect(byId["telemetry"]!.command).toContain("autoremove");
        expect(byId["release"]!.command).toContain("apt-get purge -y percona-release");
        expect(byId["release"]!.command).toContain("/etc/apt/sources.list.d/percona-release.list");
    });
});
