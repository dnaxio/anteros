import { describe, it, expect } from "bun:test";
import {
    CONFIG_ALIASES,
    CONFIG_KEYS,
    canonicalKey,
    defaultConfig,
    formatConfig,
    getConfigValue,
    parseConfig,
    setConfigValue,
} from "../lib/config";
import { mongodConf } from "../lib/mongodConf";

describe("config — one name per concept (no redundancy)", () => {
    it("has no duplicated key: every concept is stored once", () => {
        const keys = Object.keys(CONFIG_KEYS);
        // the access-control switch is `auth.enabled` alone — no `mongod.authorization`
        expect(keys).not.toContain("mongod.authorization");
        expect(keys).toContain("auth.enabled");
        // no `psmdb.*` grab-bag: each capability has its own section
        expect(keys.filter((k) => k.startsWith("psmdb."))).toEqual([]);
        for (const section of ["audit", "profiling", "ldap", "kerberos", "awsIam"]) {
            expect(keys.some((k) => k.startsWith(`${section}.`))).toBe(true);
        }
    });

    it("mongod uses mongod.conf's own spelling (bindIp, dbPath, logPath, logAppend)", () => {
        const config = defaultConfig();
        expect(Object.keys(config.mongod)).toEqual(
            expect.arrayContaining(["port", "bindIp", "dbPath", "logPath", "logAppend", "logRotate", "journal"]),
        );
        expect(config.mongod.bindIp).toBe("127.0.0.1");
        expect(config.mongod.dbPath).toBe("/var/lib/mongodb");
        expect(config.mongod.logPath).toBe("/var/log/mongodb/mongod.log");
        expect(config.mongod.logAppend).toBe(true);
    });

    it("`install.aptHold` — the apt-mark hold flag is no longer called `pin`", () => {
        expect(defaultConfig().install.aptHold).toBe(false);
        expect("pin" in defaultConfig().install).toBe(false);
    });

    it("formatConfig writes the new key names only", () => {
        const doc = JSON.parse(formatConfig(defaultConfig()));
        expect(doc.mongod.bindIp).toBeDefined();
        expect(doc.mongod.bind_ip).toBeUndefined();
        expect(doc.install.aptHold).toBeDefined();
        expect(doc.install.pin).toBeUndefined();
        expect(doc.psmdb).toBeUndefined();
        expect(doc.auth).toEqual({ enabled: false, db: "admin", username: "mdb_admin", password: "" });
    });
});

describe("config — `security.authorization` is derived from `auth.enabled`", () => {
    it("auth off → authorization disabled; auth on → authorization enabled, no second key", () => {
        const off = defaultConfig();
        expect(mongodConf(off)).toContain("  authorization: disabled");

        const on = defaultConfig();
        on.auth.enabled = true;
        expect(mongodConf(on)).toContain("  authorization: enabled");
        // the config itself carries no `authorization` key anymore
        expect(JSON.parse(formatConfig(on)).mongod.authorization).toBeUndefined();
    });

    it("a replica set forces authorization on, even without auth.enabled", () => {
        const config = defaultConfig();
        config.replicaSet.name = "rs0";
        config.replicaSet.keyFile = "/etc/mongodb/keyfile";
        expect(mongodConf(config)).toContain("  authorization: enabled");
    });

    it("the bootstrap override still wins: auth on can be rendered disabled for the first pass", () => {
        const config = defaultConfig();
        config.auth.enabled = true;
        expect(mongodConf(config, { authorization: "disabled" })).toContain("  authorization: disabled");
        expect(mongodConf(config, { authorization: "enabled" })).toContain("  authorization: enabled");
    });

    it("`mdb config set auth.enabled true` is enough — no other key to remember", () => {
        const config = defaultConfig();
        setConfigValue(config, "auth.enabled", "true");
        expect(mongodConf(config)).toContain("  authorization: enabled");
    });
});

describe("config — legacy keys are still read (never written back)", () => {
    it("old mongod.* names land on the new ones", () => {
        const config = parseConfig(
            JSON.stringify({
                mongod: {
                    port: 27020,
                    bind_ip: "0.0.0.0",
                    dbpath: "/data/db",
                    logpath: "/var/log/mongo.log",
                    logappend: false,
                },
            }),
        );
        expect(config.mongod.port).toBe(27020);
        expect(config.mongod.bindIp).toBe("0.0.0.0");
        expect(config.mongod.dbPath).toBe("/data/db");
        expect(config.mongod.logPath).toBe("/var/log/mongo.log");
        expect(config.mongod.logAppend).toBe(false);

        const back = JSON.parse(formatConfig(config));
        expect(back.mongod.bind_ip).toBeUndefined();
        expect(back.mongod.bindIp).toBe("0.0.0.0");
    });

    it("`install.pin` still reads as `install.aptHold`", () => {
        expect(parseConfig(JSON.stringify({ install: { pin: true } })).install.aptHold).toBe(true);
        expect(parseConfig(`[install]\npin = true\n`).install.aptHold).toBe(true);
    });

    it("the old `[psmdb]` section maps to its new sections (JSON and TOML)", () => {
        const config = parseConfig(
            JSON.stringify({
                install: { edition: "percona" },
                psmdb: {
                    storageEngine: "inMemory",
                    inMemorySizeGB: 4,
                    initialSyncMethod: "fileCopyBased",
                    redactClientLogData: true,
                    auditDestination: "file",
                    auditPath: "/var/log/psmdb/audit.json",
                    profilingMode: "all",
                    slowOpThresholdMs: 50,
                    profilingRateLimit: 10,
                    ldapServers: "ldap.example.com:389",
                    ldapTransportSecurity: "tls",
                    kerberosKeytab: "/etc/mongodb.keytab",
                    awsIam: true,
                    awsStsHost: "sts.example.com",
                },
            }),
        );
        expect(config.mongod.storageEngine).toBe("inMemory");
        expect(config.mongod.inMemorySizeGB).toBe(4);
        expect(config.mongod.redactClientLogData).toBe(true);
        expect(config.replicaSet.initialSyncMethod).toBe("fileCopyBased");
        expect(config.audit).toEqual({ destination: "file", format: "JSON", path: "/var/log/psmdb/audit.json", filter: "" });
        expect(config.profiling).toEqual({ mode: "all", slowOpThresholdMs: 50, rateLimit: 10 });
        expect(config.ldap.servers).toBe("ldap.example.com:389");
        expect(config.ldap.transportSecurity).toBe("tls");
        expect(config.kerberos.keytab).toBe("/etc/mongodb.keytab");
        expect(config.awsIam).toEqual({ enabled: true, stsHost: "sts.example.com" });

        const toml = parseConfig(`[psmdb]\nredactClientLogData = true\n`);
        expect(toml.mongod.redactClientLogData).toBe(true);
        // and the new form does not bring `psmdb` back
        expect(JSON.parse(formatConfig(config)).psmdb).toBeUndefined();
    });

    it("legacy `mongod.authorization = \"enabled\"` turns auth on (when the file has no `auth.enabled`)", () => {
        const legacy = parseConfig(JSON.stringify({ mongod: { authorization: "enabled" } }));
        expect(legacy.auth.enabled).toBe(true);
        expect(mongodConf(legacy)).toContain("  authorization: enabled");

        // `auth.enabled` in the same file wins — `mongod.authorization` is not a second switch
        const explicit = parseConfig(JSON.stringify({ mongod: { authorization: "enabled" }, auth: { enabled: false } }));
        expect(explicit.auth.enabled).toBe(false);
        expect(mongodConf(explicit)).toContain("  authorization: disabled");

        // `disabled` there is the default — nothing to do
        expect(parseConfig(JSON.stringify({ mongod: { authorization: "disabled" } })).auth.enabled).toBe(false);
    });

    it("get/set accept an old key name and land on the current one", () => {
        const config = defaultConfig();
        setConfigValue(config, "mongod.bind_ip", "0.0.0.0");
        expect(config.mongod.bindIp).toBe("0.0.0.0");
        expect(getConfigValue(config, "mongod.bind_ip")).toBe("0.0.0.0");
        expect(getConfigValue(config, "mongod.bindIp")).toBe("0.0.0.0");
        setConfigValue(config, "psmdb.awsIam", "true");
        expect(config.awsIam.enabled).toBe(true);
        expect(getConfigValue(config, "awsIam.enabled")).toBe(true);
    });

    it("canonicalKey: current key unchanged, old key → new key, unknown untouched", () => {
        expect(canonicalKey("mongod.port")).toBe("mongod.port");
        expect(canonicalKey("mongod.bind_ip")).toBe("mongod.bindIp");
        expect(canonicalKey("psmdb.kerberosKeytab")).toBe("kerberos.keytab");
        expect(canonicalKey("nope.nothing")).toBe("nope.nothing");
        // every alias points at a key that exists today
        for (const [from, to] of Object.entries(CONFIG_ALIASES)) {
            expect(CONFIG_KEYS[to as keyof typeof CONFIG_KEYS], `${from} → ${to}`).toBeDefined();
        }
    });

    it("an unknown key is still refused, with the list of the known ones", () => {
        expect(() => parseConfig(JSON.stringify({ mongod: { nope: 1 } }))).toThrow(/Unknown config key 'mongod\.nope'/);
    });
});
