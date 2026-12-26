import { afterAll, describe, it, expect } from "bun:test";
import { mkdtemp, rm, mkdir, writeFile, chmod } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultConfig, formatConfig, parseConfig, setConfigValue } from "../lib/config";
import { MdbError } from "../lib/errors";
import { parseOsRelease, platformFrom } from "../lib/detect";
import { parseMongoVersion } from "../lib/versions";
import { installPlan } from "../lib/install";
import { mongodConf } from "../lib/mongodConf";
import { authMechanisms, psmdbDoc, psmdbFeatures, psmdbSteps } from "../lib/psmdb";
import { hotBackupCommand, hotBackupName, isBackupArchive, runBackup } from "../lib/backup";

const DEBIAN = platformFrom(parseOsRelease("ID=debian\nVERSION_CODENAME=bookworm\n"), "x64");
const tmp = await mkdtemp(join(tmpdir(), "mdb-psmdb-"));
afterAll(async () => {
    await rm(tmp, { recursive: true, force: true });
});

function percona() {
    const config = defaultConfig();
    config.install.edition = "percona";
    return config;
}

describe("Percona features — their own config sections", () => {
    it("defaults: everything off", () => {
        const config = defaultConfig();
        expect(config.mongod.storageEngine).toBe("wiredTiger");
        expect(config.mongod.inMemorySizeGB).toBe(0);
        expect(config.mongod.redactClientLogData).toBe(false);
        expect(config.replicaSet.initialSyncMethod).toBe("logical");
        expect(config.audit).toEqual({ destination: "", format: "JSON", path: "", filter: "" });
        expect(config.profiling).toEqual({ mode: "off", slowOpThresholdMs: 100, rateLimit: 0 });
        expect(config.ldap).toEqual({
            servers: "",
            transportSecurity: "none",
            queryUser: "",
            queryPassword: "",
            userToDNMapping: "",
            authzQueryTemplate: "",
        });
        expect(config.kerberos).toEqual({ keytab: "" });
        expect(config.awsIam).toEqual({ enabled: false, stsHost: "" });
    });

    it("round-trips through JSON", () => {
        const config = percona();
        config.mongod.storageEngine = "inMemory";
        config.mongod.inMemorySizeGB = 4;
        config.audit.destination = "file";
        config.audit.path = "/var/log/psmdb/audit.json";
        config.audit.filter = '{"users.user":"tim"}';
        config.profiling.mode = "all";
        config.profiling.rateLimit = 100;
        config.ldap.servers = "ldap.example.com:389";
        config.ldap.transportSecurity = "tls";
        config.ldap.queryUser = "cn=admin,dc=x,dc=com";
        config.ldap.queryPassword = "pw";
        config.ldap.userToDNMapping = '[{"match":"(.+)","substitution":"uid={0},dc=x,dc=com"}]';
        config.ldap.authzQueryTemplate = "dc=x,dc=com??sub?(&(objectClass=groupOfNames)(member={PROVIDED_USER}))";
        config.kerberos.keytab = "/etc/mongodb.keytab";
        config.awsIam.enabled = true;
        config.awsIam.stsHost = "sts.example.com";

        const text = formatConfig(config);
        const parsed = JSON.parse(text);
        expect(parsed.mongod.storageEngine).toBe("inMemory");
        expect(parsed.audit.destination).toBe("file");
        expect(parseConfig(text).audit).toEqual(config.audit);
        expect(parseConfig(text).ldap).toEqual(config.ldap);
        expect(parseConfig(text).profiling).toEqual(config.profiling);
        expect(parseConfig(text).kerberos).toEqual(config.kerberos);
        expect(parseConfig(text).awsIam).toEqual(config.awsIam);
        expect(parseConfig(text).mongod.storageEngine).toBe("inMemory");
    });

    it("validates: engine, audit destination, profiling mode, rate limit, JSON fields, hosts", () => {
        const config = defaultConfig();
        expect(() => setConfigValue(config, "mongod.storageEngine", "rocksdb")).toThrow(/must be one of/);
        expect(() => setConfigValue(config, "audit.destination", "s3")).toThrow(/must be empty or one of/);
        expect(() => setConfigValue(config, "profiling.mode", "lazy")).toThrow(/must be one of/);
        expect(() => setConfigValue(config, "profiling.rateLimit", "1001")).toThrow(/between 0 and 1000/);
        expect(() => setConfigValue(config, "profiling.slowOpThresholdMs", "-1")).toThrow(/between 0 and 1000000/);
        expect(() => setConfigValue(config, "audit.filter", "{not json")).toThrow(/valid JSON/);
        expect(() => setConfigValue(config, "ldap.servers", "ldap; rm -rf /")).toThrow(/host\[:port\]/);
        expect(() => setConfigValue(config, "awsIam.stsHost", "sts; id")).toThrow(/host name or IP/);
        expect(() => setConfigValue(config, "ldap.transportSecurity", "ssl")).toThrow(/must be one of/);
    });

    it("lists the enabled features and refuses them on MongoDB Community Edition", () => {
        const config = defaultConfig();
        expect(psmdbFeatures(config)).toEqual([]);
        config.mongod.redactClientLogData = true;
        expect(psmdbFeatures(config)).toEqual(["mongod.redactClientLogData"]);
        try {
            mongodConf(config);
            throw new Error("should have thrown");
        } catch (err: any) {
            expect(err.code).toBe("PSMDB_EDITION");
            expect(err.message).toContain("redactClientLogData");
        }
    });
});

describe("psmdb — mongod.conf fragments", () => {
    it("Percona Memory Engine: storage.engine inMemory + inMemorySizeGB", () => {
        const config = percona();
        config.mongod.storageEngine = "inMemory";
        config.mongod.inMemorySizeGB = 2;
        const yaml = mongodConf(config);
        expect(yaml).toContain("  engine: inMemory");
        expect(yaml).toContain("  inMemory:");
        expect(yaml).toContain("      inMemorySizeGB: 2");

        config.mongod.inMemorySizeGB = 0;
        expect(psmdbDoc(config).storage).toEqual({ engine: "inMemory" });
    });

    it("log redaction: security.redactClientLogData", () => {
        const config = percona();
        config.mongod.redactClientLogData = true;
        expect(mongodConf(config)).toContain("  redactClientLogData: true");
    });

    it("auditing: auditLog.destination / format / path / filter", () => {
        const config = percona();
        config.audit.destination = "file";
        config.audit.path = "/var/log/psmdb/audit.json";
        config.audit.format = "JSON";
        config.audit.filter = '{"users.user":"tim"}';
        const doc = psmdbDoc(config);
        expect(doc.auditLog).toEqual({
            destination: "file",
            format: "JSON",
            path: "/var/log/psmdb/audit.json",
            filter: { "users.user": "tim" },
        });
        expect(mongodConf(config)).toContain("auditLog:");
        expect(mongodConf(config)).toContain("  destination: file");

        const syslog = percona();
        syslog.audit.destination = "syslog";
        expect(psmdbDoc(syslog).auditLog).toEqual({ destination: "syslog" });
    });

    it("auditing to a file needs a path; BSON cannot carry a filter", () => {
        const config = percona();
        config.audit.destination = "file";
        expect(() => psmdbDoc(config)).toThrow(/audit\.path/);

        config.audit.path = "/var/log/psmdb/audit.bson";
        config.audit.format = "BSON";
        config.audit.filter = '{"users.user":"tim"}';
        expect(() => psmdbDoc(config)).toThrow(/BSON/);
    });

    it("profiler: mode + slowOpThresholdMs + rateLimit (rate limit needs mode all)", () => {
        const config = percona();
        config.profiling.mode = "all";
        config.profiling.slowOpThresholdMs = 200;
        config.profiling.rateLimit = 100;
        expect(psmdbDoc(config).operationProfiling).toEqual({ mode: "all", slowOpThresholdMs: 200, rateLimit: 100 });
        expect(mongodConf(config)).toContain("operationProfiling:");

        const slow = percona();
        slow.profiling.mode = "slowOp";
        expect(psmdbDoc(slow).operationProfiling).toEqual({ mode: "slowOp", slowOpThresholdMs: 100 });

        config.profiling.mode = "slowOp";
        expect(() => psmdbDoc(config)).toThrow(/profiling\.mode = "all"/);
    });

    it("LDAP: security.ldap {servers, transportSecurity, queryUser, queryPassword, userToDNMapping, authz} + PLAIN", () => {
        const config = percona();
        config.ldap.servers = "ldap.example.com:389,ldap2.example.com:389";
        config.ldap.transportSecurity = "tls";
        config.ldap.queryUser = "cn=admin,dc=x,dc=com";
        config.ldap.queryPassword = "pw";
        config.ldap.userToDNMapping = '[{"match":"(.+)","substitution":"uid={0},dc=x,dc=com"}]';
        config.ldap.authzQueryTemplate = "dc=x,dc=com??sub?(&(objectClass=groupOfNames)(member={PROVIDED_USER}))";

        const doc = psmdbDoc(config);
        expect(doc.security.ldap).toEqual({
            servers: "ldap.example.com:389,ldap2.example.com:389",
            transportSecurity: "tls",
            queryUser: "cn=admin,dc=x,dc=com",
            queryPassword: "pw",
            userToDNMapping: [{ match: "(.+)", substitution: "uid={0},dc=x,dc=com" }],
            authz: { queryTemplate: "dc=x,dc=com??sub?(&(objectClass=groupOfNames)(member={PROVIDED_USER}))" },
        });
        expect(doc.setParameter).toEqual({ authenticationMechanisms: "PLAIN" });
        expect(authMechanisms(config)).toEqual(["PLAIN"]);
    });

    it("Kerberos and AWS IAM: GSSAPI / MONGODB-AWS, combined mechanisms, awsStsHost", () => {
        const config = percona();
        config.ldap.servers = "ldap.example.com";
        config.kerberos.keytab = "/etc/mongodb.keytab";
        config.awsIam.enabled = true;
        config.awsIam.stsHost = "sts.example.com";
        expect(authMechanisms(config)).toEqual(["PLAIN", "GSSAPI", "MONGODB-AWS"]);
        expect(psmdbDoc(config).setParameter).toEqual({
            authenticationMechanisms: "PLAIN,GSSAPI,MONGODB-AWS",
            awsStsHost: "sts.example.com",
        });
    });
});

describe("psmdb — install plan", () => {
    it("audit directory and Kerberos env steps come before the mongod.conf", () => {
        const config = percona();
        config.audit.destination = "file";
        config.audit.path = "/var/log/psmdb/audit.json";
        config.kerberos.keytab = "/etc/mongodb.keytab";

        const steps = psmdbSteps(config);
        expect(steps.map((s) => s.id)).toEqual(["psmdb-audit-dir", "psmdb-kerberos-keytab"]);
        expect(steps[0]!.command).toBe("sudo install -d -o mongodb -g mongodb -m 750 '/var/log/psmdb'");
        expect(steps[1]!.command).toContain("sudo chown mongodb:mongodb '/etc/mongodb.keytab'");
        expect(steps[1]!.command).toContain("chmod 600 '/etc/mongodb.keytab'");
        expect(steps[1]!.command).toContain("KRB5_KTNAME=/etc/mongodb.keytab");

        const plan = installPlan({ platform: DEBIAN, version: parseMongoVersion("8.0", "percona"), config });
        const ids = plan.map((s) => s.id);
        expect(ids.indexOf("psmdb-audit-dir")).toBeLessThan(ids.indexOf("mongod-conf"));
        expect(ids.indexOf("psmdb-kerberos-keytab")).toBeLessThan(ids.indexOf("mongod-conf"));
    });

    it("refuses [psmdb] features on the mongodb edition at plan time", () => {
        const config = defaultConfig();
        config.awsIam.enabled = true;
        try {
            installPlan({ platform: DEBIAN, version: parseMongoVersion("8"), config });
            throw new Error("should have thrown");
        } catch (err: any) {
            expect(err.code).toBe("PSMDB_EDITION");
        }
    });

    it("no psmdb step when nothing is enabled", () => {
        const config = percona();
        expect(psmdbSteps(config)).toEqual([]);
    });
});

describe("psmdb — hot backup (createBackup)", () => {
    it("names the tar archive and builds the createBackup command", () => {
        const at = new Date(2026, 11, 24, 3, 0, 0);
        expect(hotBackupName(at)).toBe("mdb-2026-12-24_03-00-00.tar");
        expect(isBackupArchive("mdb-2026-12-24_03-00-00.tar")).toBe(true);

        const config = percona();
        const cmd = hotBackupCommand(config, "/var/backups/mdb/mdb-2026-12-24_03-00-00.tar", {});
        expect(cmd.startsWith("mongosh --quiet --host 127.0.0.1 --port 27017 --eval '")).toBe(true);
        expect(cmd).toContain("runCommand({createBackup: 1, archive:");
        expect(cmd).toContain("/var/backups/mdb/mdb-2026-12-24_03-00-00.tar");
    });

    it("adds the credentials when auth is enabled", () => {
        const config = percona();
        config.auth.enabled = true;
        config.backup.username = "mdb_backup";
        config.backup.password = "backuppass";
        const cmd = hotBackupCommand(config, "/tmp/a.tar", {});
        expect(cmd).toContain("--username 'mdb_backup'");
        expect(cmd).toContain("--password 'backuppass'");
        expect(cmd).toContain("--authenticationDatabase 'admin'");
    });

    it("does not leak the password from the env into a standalone (no auth) command", () => {
        const config = percona();
        const cmd = hotBackupCommand(config, "/tmp/a.tar", { MDB_BACKUP_PASSWORD: "leak" });
        expect(cmd).not.toContain("leak");
        expect(cmd).not.toContain("--password");
    });

    it("runBackup with backup.hot runs createBackup and journals a .tar archive", async () => {
        const bin = join(tmp, "bin");
        await mkdir(bin, { recursive: true });
        const tool = join(bin, "mongosh");
        await writeFile(
            tool,
            `#!/bin/bash\necho "$@" >> "${join(tmp, "hot.log")}"\nfor a in "$@"; do case "$a" in *archive*) f=$(echo "$a" | sed -n 's/.*archive: "\\([^"]*\\)".*/\\1/p'); [ -n "$f" ] && echo tar > "$f";; esac; done\nexit 0\n`,
        );
        await chmod(tool, 0o755);

        const config = percona();
        config.backup.hot = true;
        config.backup.directory = join(tmp, "hot-archives");
        const env = { ...process.env, PATH: `${bin}:${process.env.PATH}` };

        const result = await runBackup(config, { at: new Date(2026, 11, 24, 3, 0, 0), journal: false, env });
        expect(result.archive.endsWith("mdb-2026-12-24_03-00-00.tar")).toBe(true);
        expect(result.bytes).toBe(4);
    });

    it("backup.hot on the mongodb edition is refused", async () => {
        const config = defaultConfig();
        config.backup.hot = true;
        config.backup.directory = join(tmp, "hot-nope");
        await expect(runBackup(config, { journal: false })).rejects.toThrow(/Percona Server for MongoDB/);
    });
});
