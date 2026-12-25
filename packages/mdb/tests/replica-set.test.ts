import { describe, it, expect } from "bun:test";
import { defaultConfig, formatConfig, parseConfig, setConfigValue } from "../lib/config";
import { MdbError } from "../lib/errors";
import { parseOsRelease, platformFrom } from "../lib/detect";
import { parseMongoVersion } from "../lib/versions";
import { installPlan } from "../lib/install";
import { mongodConf } from "../lib/mongodConf";
import {
    defaultReplicaMember,
    replicaInitCommand,
    replicaInitDocument,
    replicaInitScript,
    replicaKeyfileCommand,
    replicaMembers,
} from "../lib/replicaSet";

const DEBIAN = platformFrom(parseOsRelease("ID=debian\nVERSION_CODENAME=bookworm\n"), "x64");

function withReplica() {
    const config = defaultConfig();
    config.replicaSet.name = "rs0";
    config.replicaSet.keyFile = "/etc/mongodb/keyfile";
    return config;
}

describe("replicaSet — config", () => {
    it("defaults: no name, no keyfile, no members (standalone)", () => {
        const config = defaultConfig();
        expect(config.replicaSet).toEqual({ name: "", keyFile: "", members: [] });
    });

    it("accepts a list of host:port members, comma-separated or as a TOML array", () => {
        const config = defaultConfig();
        setConfigValue(config, "replicaSet.members", "mongo1.example.net:27017, mongo2.example.net:27017");
        expect(config.replicaSet.members).toEqual(["mongo1.example.net:27017", "mongo2.example.net:27017"]);
        setConfigValue(config, "replicaSet.members", ["mongo3.example.net:27018", "[::1]:27017"]);
        expect(config.replicaSet.members).toEqual(["mongo3.example.net:27018", "[::1]:27017"]);
    });

    it("refuses a member without host, without a valid port, or with shell metacharacters", () => {
        const config = defaultConfig();
        for (const bad of ["mongo1", "mongo1:0", "mongo1:99999", "mongo1:abc", "mongo1:27017; rm -rf /"]) {
            expect(() => setConfigValue(config, "replicaSet.members", bad)).toThrow(MdbError);
        }
        // an empty value clears the list (back to this host alone)
        setConfigValue(config, "replicaSet.members", "");
        expect(config.replicaSet.members).toEqual([]);
    });

    it("validates the replica set name and the keyfile path", () => {
        const config = defaultConfig();
        setConfigValue(config, "replicaSet.name", "rs0");
        expect(config.replicaSet.name).toBe("rs0");
        setConfigValue(config, "replicaSet.name", "");
        expect(config.replicaSet.name).toBe("");
        expect(() => setConfigValue(config, "replicaSet.name", "rs 0; x")).toThrow(/replica set name/);

        setConfigValue(config, "replicaSet.keyFile", "/etc/mongodb/keyfile");
        expect(config.replicaSet.keyFile).toBe("/etc/mongodb/keyfile");
        setConfigValue(config, "replicaSet.keyFile", "");
        expect(config.replicaSet.keyFile).toBe("");
        expect(() => setConfigValue(config, "replicaSet.keyFile", "relative/keyfile")).toThrow(/absolute path/);
    });

    it("round-trips through JSON", () => {
        const config = withReplica();
        config.replicaSet.members = ["mongo1.example.net:27017", "mongo2.example.net:27017"];
        const text = formatConfig(config);
        const parsed = JSON.parse(text);
        expect(parsed.replicaSet.name).toBe("rs0");
        expect(parsed.replicaSet.keyFile).toBe("/etc/mongodb/keyfile");
        expect(parseConfig(text).replicaSet).toEqual(config.replicaSet);
    });
});

describe("replicaSet — members and rs.initiate document", () => {
    it("defaults to this host:mongod.port (0.0.0.0 → 127.0.0.1, IPv6 bracketed)", () => {
        const config = defaultConfig();
        expect(defaultReplicaMember(config)).toBe("127.0.0.1:27017");
        config.mongod.bind_ip = "0.0.0.0";
        expect(defaultReplicaMember(config)).toBe("127.0.0.1:27017");
        config.mongod.bind_ip = "10.0.0.5";
        config.mongod.port = 27018;
        expect(defaultReplicaMember(config)).toBe("10.0.0.5:27018");
        config.mongod.bind_ip = "2001:db8::5";
        expect(defaultReplicaMember(config)).toBe("[2001:db8::5]:27018");
    });

    it("builds the members array with _id 0..n — explicit members win over the default", () => {
        const config = withReplica();
        expect(replicaMembers(config)).toEqual([{ _id: 0, host: "127.0.0.1:27017" }]);

        config.replicaSet.members = ["mongo1.example.net:27017", "mongo2.example.net:27017", "mongo3.example.net:27017"];
        expect(replicaMembers(config)).toEqual([
            { _id: 0, host: "mongo1.example.net:27017" },
            { _id: 1, host: "mongo2.example.net:27017" },
            { _id: 2, host: "mongo3.example.net:27017" },
        ]);
        expect(replicaInitDocument(config)).toEqual({
            _id: "rs0",
            members: [
                { _id: 0, host: "mongo1.example.net:27017" },
                { _id: 1, host: "mongo2.example.net:27017" },
                { _id: 2, host: "mongo3.example.net:27017" },
            ],
        });
    });

    it("rs.initiate command: mongosh on this host/port, the document, idempotent, waits for PRIMARY", () => {
        const config = withReplica();
        config.mongod.port = 27018;
        config.replicaSet.members = ["mongo1.example.net:27018", "mongo2.example.net:27018"];

        const cmd = replicaInitCommand(config);
        expect(cmd.startsWith("mongosh --quiet --host 127.0.0.1 --port 27018 --eval '")).toBe(true);
        expect(cmd).toContain("rs.initiate(");
        expect(cmd).toContain('"_id":"rs0"');
        expect(cmd).toContain("mongo1.example.net:27018");
        expect(cmd).toContain("mongo2.example.net:27018");
        expect(cmd).toContain("isWritablePrimary");
        // already-if-initiated guard
        expect(replicaInitScript(config)).toContain("rs.status()");
        expect(replicaInitScript(config)).toContain("e.code !== 23");
    });

    it("keyfile command: openssl rand -base64 756, 0400, owned by mongodb, never overwrite an existing key", () => {
        const config = withReplica();
        const cmd = replicaKeyfileCommand(config);
        expect(cmd).toContain("sudo install -d -o mongodb -g mongodb -m 700 '/etc/mongodb'");
        expect(cmd).toContain("test -f /etc/mongodb/keyfile || openssl rand -base64 756 > /etc/mongodb/keyfile");
        expect(cmd).toContain("sudo chmod 400 '/etc/mongodb/keyfile'");
        expect(cmd).toContain("sudo chown mongodb:mongodb '/etc/mongodb/keyfile'");
    });
});

describe("replicaSet — mongod.conf", () => {
    it("writes security.keyFile (not under replication) and authorization: enabled", () => {
        const config = withReplica();
        config.mongod.authorization = "disabled"; // ignored — keyFile implies authorization
        const yaml = mongodConf(config);
        expect(yaml).toContain("security:");
        expect(yaml).toContain("  authorization: enabled");
        expect(yaml).toContain("  keyFile: /etc/mongodb/keyfile");
        expect(yaml).toContain("replication:");
        expect(yaml).toContain("  replSetName: rs0");
        expect(yaml).not.toContain("  replSetName: rs0\n  security:");
    });

    it("refuses a replica set without a keyFile", () => {
        const config = defaultConfig();
        config.replicaSet.name = "rs0";
        expect(() => mongodConf(config)).toThrow(/keyFile/);
    });
});

describe("replicaSet — install plan", () => {
    it("keyfile before the conf, rs.initiate after the start, admin user via the localhost exception", () => {
        const config = withReplica();
        const plan = installPlan({ platform: DEBIAN, version: parseMongoVersion("8"), config });
        const ids = plan.map((s) => s.id);

        expect(ids).toContain("replica-keyfile");
        expect(ids).toContain("replica-init");
        expect(ids.indexOf("replica-keyfile")).toBeLessThan(ids.indexOf("mongod-conf"));
        expect(ids.indexOf("replica-init")).toBeGreaterThan(ids.indexOf("start"));
        expect(ids.indexOf("replica-init")).toBeLessThan(ids.indexOf("admin-user"));

        const byId = Object.fromEntries(plan.map((s) => [s.id, s]));
        expect(byId["mongod-conf"]!.command).toContain("  authorization: enabled");
        expect(byId["mongod-conf"]!.command).toContain("  keyFile: /etc/mongodb/keyfile");
        expect(byId["mongod-conf"]!.command).toContain("  replSetName: rs0");
        expect(byId["replica-init"]!.command).toContain("rs.initiate(");
        expect(byId["admin-user"]!.title).toContain("localhost exception");
    });

    it("a replica set never writes authorization: disabled and skips the conf-enabled restart", () => {
        const config = withReplica();
        const plan = installPlan({ platform: DEBIAN, version: parseMongoVersion("8"), config });
        const ids = plan.map((s) => s.id);
        expect(ids).not.toContain("mongod-conf-auth");
        expect(ids).not.toContain("restart");
        const conf = plan.find((s) => s.id === "mongod-conf")!;
        expect(conf.command).not.toContain("authorization: disabled");
    });

    it("a replica set with a dedicated backup user authenticates as admin (localhost exception closed)", () => {
        const config = withReplica();
        config.auth.password = "adminpass";
        config.backup.enabled = true;
        config.backup.username = "mdb_backup";
        config.backup.password = "backuppass";

        const plan = installPlan({ platform: DEBIAN, version: parseMongoVersion("8"), config });
        const backup = plan.find((s) => s.id === "backup-user")!;
        expect(backup.command).toContain("--username 'mdb_admin'");
        expect(backup.command).toContain("--password 'adminpass'");
        expect(backup.command).toContain("--authenticationDatabase 'admin'");
        expect(backup.command).toContain('createUser({user: "mdb_backup"');
    });

    it("standalone auth keeps the disabled-bootstrap flow (unchanged)", () => {
        const config = defaultConfig();
        config.auth.enabled = true;
        const ids = installPlan({ platform: DEBIAN, version: parseMongoVersion("8"), config }).map((s) => s.id);
        expect(ids).toContain("mongod-conf-auth");
        expect(ids).toContain("restart");
        expect(ids).not.toContain("replica-keyfile");
        expect(ids).not.toContain("replica-init");
    });

    it("refuses auth.db other than admin for a replica set (first user must be in admin)", () => {
        const config = withReplica();
        config.auth.db = "ops";
        try {
            installPlan({ platform: DEBIAN, version: parseMongoVersion("8"), config });
            throw new Error("should have thrown");
        } catch (err: any) {
            expect(err.code).toBe("REPLICA_AUTH_DB");
            expect(err.message).toContain('auth.db = "admin"');
        }
    });
});

describe("replicaSet — members 2 and 3 are idempotent", () => {
    it("the admin createUser tolerates an already-replicated user (standalone stays strict)", async () => {
        const { createAdminUserCommand } = await import("../lib/mongodConf");
        const config = withReplica();
        const rs = createAdminUserCommand(config);
        expect(rs.startsWith("mongosh --quiet --host 127.0.0.1 --port 27017 --eval 'try { ")).toBe(true);
        expect(rs).toContain("51003");
        expect(rs).toContain("already exists");

        config.replicaSet.name = "";
        expect(createAdminUserCommand(config)).not.toContain("try { ");
    });

    it("the backup createUser tolerates an already-replicated user too", async () => {
        const { createBackupUserCommand } = await import("../lib/backup");
        const config = withReplica();
        config.backup.username = "mdb_backup";
        config.backup.password = "backuppass";
        const cmd = createBackupUserCommand(config, { authenticate: true });
        expect(cmd).toContain("try { db.getSiblingDB");
        expect(cmd).toContain("--username 'mdb_admin'");

        config.replicaSet.name = "";
        expect(createBackupUserCommand(config, { authenticate: true })).not.toContain("try { db.getSiblingDB");
    });
});
