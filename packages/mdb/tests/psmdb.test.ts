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

describe("psmdb — the [psmdb] config section", () => {
    it("defaults: everything off", () => {
        const config = defaultConfig();
        expect(config.psmdb).toEqual({
            storageEngine: "wiredTiger",
            initialSyncMethod: "logical",
            inMemorySizeGB: 0,
            redactClientLogData: false,
            auditDestination: "",
            auditFormat: "JSON",
            auditPath: "",
            auditFilter: "",
            profilingMode: "off",
            slowOpThresholdMs: 100,
            profilingRateLimit: 0,
            ldapServers: "",
            ldapTransportSecurity: "none",
            ldapQueryUser: "",
            ldapQueryPassword: "",
            ldapUserToDNMapping: "",
            ldapAuthzQueryTemplate: "",
            kerberosKeytab: "",
            awsIam: false,
            awsStsHost: "",
        });
    });

    it("round-trips through JSON", () => {
        const config = percona();
        config.psmdb.storageEngine = "inMemory";
        config.psmdb.inMemorySizeGB = 4;
        config.psmdb.auditDestination = "file";
        config.psmdb.auditPath = "/var/log/psmdb/audit.json";
        config.psmdb.auditFilter = '{"users.user":"tim"}';
        config.psmdb.profilingMode = "all";
        config.psmdb.profilingRateLimit = 100;
        config.psmdb.ldapServers = "ldap.example.com:389";
        config.psmdb.ldapTransportSecurity = "tls";
        config.psmdb.ldapQueryUser = "cn=admin,dc=x,dc=com";
        config.psmdb.ldapQueryPassword = "pw";
        config.psmdb.ldapUserToDNMapping = '[{"match":"(.+)","substitution":"uid={0},dc=x,dc=com"}]';
        config.psmdb.ldapAuthzQueryTemplate = "dc=x,dc=com??sub?(&(objectClass=groupOfNames)(member={PROVIDED_USER}))";
        config.psmdb.kerberosKeytab = "/etc/mongodb.keytab";
        config.psmdb.awsIam = true;
        config.psmdb.awsStsHost = "sts.example.com";

        const text = formatConfig(config);
        const parsed = JSON.parse(text);
        expect(parsed.psmdb.storageEngine).toBe("inMemory");
        expect(parsed.psmdb.auditDestination).toBe("file");
        expect(parseConfig(text).psmdb).toEqual(config.psmdb);
    });

    it("validates: engine, audit destination, profiling mode, rate limit, JSON fields, hosts", () => {
        const config = defaultConfig();
        expect(() => setConfigValue(config, "psmdb.storageEngine", "rocksdb")).toThrow(/must be one of/);
        expect(() => setConfigValue(config, "psmdb.auditDestination", "s3")).toThrow(/must be empty or one of/);
        expect(() => setConfigValue(config, "psmdb.profilingMode", "lazy")).toThrow(/must be one of/);
        expect(() => setConfigValue(config, "psmdb.profilingRateLimit", "1001")).toThrow(/between 0 and 1000/);
        expect(() => setConfigValue(config, "psmdb.slowOpThresholdMs", "-1")).toThrow(/between 0 and 1000000/);
        expect(() => setConfigValue(config, "psmdb.auditFilter", "{not json")).toThrow(/valid JSON/);
        expect(() => setConfigValue(config, "psmdb.ldapServers", "ldap; rm -rf /")).toThrow(/host\[:port\]/);
        expect(() => setConfigValue(config, "psmdb.awsStsHost", "sts; id")).toThrow(/host name or IP/);
        expect(() => setConfigValue(config, "psmdb.ldapTransportSecurity", "ssl")).toThrow(/must be one of/);
    });

    it("lists the enabled features and refuses them on MongoDB Community Edition", () => {
        const config = defaultConfig();
        expect(psmdbFeatures(config)).toEqual([]);
        config.psmdb.redactClientLogData = true;
        expect(psmdbFeatures(config)).toEqual(["redactClientLogData"]);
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
        config.psmdb.storageEngine = "inMemory";
        config.psmdb.inMemorySizeGB = 2;
        const yaml = mongodConf(config);
        expect(yaml).toContain("  engine: inMemory");
        expect(yaml).toContain("  inMemory:");
        expect(yaml).toContain("      inMemorySizeGB: 2");

        config.psmdb.inMemorySizeGB = 0;
        expect(psmdbDoc(config).storage).toEqual({ engine: "inMemory" });
    });

    it("log redaction: security.redactClientLogData", () => {
        const config = percona();
        config.psmdb.redactClientLogData = true;
        expect(mongodConf(config)).toContain("  redactClientLogData: true");
    });

    it("auditing: auditLog.destination / format / path / filter", () => {
        const config = percona();
        config.psmdb.auditDestination = "file";
        config.psmdb.auditPath = "/var/log/psmdb/audit.json";
        config.psmdb.auditFormat = "JSON";
        config.psmdb.auditFilter = '{"users.user":"tim"}';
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
        syslog.psmdb.auditDestination = "syslog";
        expect(psmdbDoc(syslog).auditLog).toEqual({ destination: "syslog" });
    });

    it("auditing to a file needs a path; BSON cannot carry a filter", () => {
        const config = percona();
        config.psmdb.auditDestination = "file";
        expect(() => psmdbDoc(config)).toThrow(/auditPath/);

        config.psmdb.auditPath = "/var/log/psmdb/audit.bson";
        config.psmdb.auditFormat = "BSON";
        config.psmdb.auditFilter = '{"users.user":"tim"}';
        expect(() => psmdbDoc(config)).toThrow(/BSON/);
    });

    it("profiler: mode + slowOpThresholdMs + rateLimit (rate limit needs mode all)", () => {
        const config = percona();
        config.psmdb.profilingMode = "all";
        config.psmdb.slowOpThresholdMs = 200;
        config.psmdb.profilingRateLimit = 100;
        expect(psmdbDoc(config).operationProfiling).toEqual({ mode: "all", slowOpThresholdMs: 200, rateLimit: 100 });
        expect(mongodConf(config)).toContain("operationProfiling:");

        const slow = percona();
        slow.psmdb.profilingMode = "slowOp";
        expect(psmdbDoc(slow).operationProfiling).toEqual({ mode: "slowOp", slowOpThresholdMs: 100 });

        config.psmdb.profilingMode = "slowOp";
        expect(() => psmdbDoc(config)).toThrow(/profilingMode = "all"/);
    });

    it("LDAP: security.ldap {servers, transportSecurity, queryUser, queryPassword, userToDNMapping, authz} + PLAIN", () => {
        const config = percona();
        config.psmdb.ldapServers = "ldap.example.com:389,ldap2.example.com:389";
        config.psmdb.ldapTransportSecurity = "tls";
        config.psmdb.ldapQueryUser = "cn=admin,dc=x,dc=com";
        config.psmdb.ldapQueryPassword = "pw";
        config.psmdb.ldapUserToDNMapping = '[{"match":"(.+)","substitution":"uid={0},dc=x,dc=com"}]';
        config.psmdb.ldapAuthzQueryTemplate = "dc=x,dc=com??sub?(&(objectClass=groupOfNames)(member={PROVIDED_USER}))";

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
        config.psmdb.ldapServers = "ldap.example.com";
        config.psmdb.kerberosKeytab = "/etc/mongodb.keytab";
        config.psmdb.awsIam = true;
        config.psmdb.awsStsHost = "sts.example.com";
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
        config.psmdb.auditDestination = "file";
        config.psmdb.auditPath = "/var/log/psmdb/audit.json";
        config.psmdb.kerberosKeytab = "/etc/mongodb.keytab";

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
        config.psmdb.awsIam = true;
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
