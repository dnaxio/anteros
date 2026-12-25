import { describe, it, expect } from "bun:test";
import { defaultConfig, type MdbConfig } from "../lib/config";
import { MdbError } from "../lib/errors";
import {
    assertRemovableMember,
    assertReplicaMember,
    assertReplicaSetEnabled,
    parseReplicaStatus,
    replicaAddCommand,
    replicaCommand,
    replicaRemoveCommand,
    replicaRemoveScript,
    replicaStatusCommand,
    replicaStatusScript,
    replicaStepdownCommand,
} from "../lib/replicaSet";

function rsConfig(): MdbConfig {
    const config = defaultConfig();
    config.replicaSet.name = "rs0";
    config.replicaSet.keyFile = "/etc/mongodb/keyfile";
    config.replicaSet.members = ["mongo1.example.net:27017", "mongo2.example.net:27017", "mongo3.example.net:27017"];
    config.auth.enabled = true;
    return config;
}

describe("rs commands — rs.status / rs.add / rs.remove / rs.stepdown", () => {
    it("refuses a config that is not a replica set — RS_NOT_CONFIGURED", () => {
        try {
            assertReplicaSetEnabled(defaultConfig());
            throw new Error("expected RS_NOT_CONFIGURED");
        } catch (err) {
            expect(err).toBeInstanceOf(MdbError);
            expect((err as MdbError).code).toBe("RS_NOT_CONFIGURED");
            expect((err as MdbError).message).toContain("replicaSet.name");
        }
    });

    it("validates host:port members (hostname, IPv4, bracketed IPv6) and refuses the rest", () => {
        expect(assertReplicaMember("mongo4.example.net:27017")).toBe("mongo4.example.net:27017");
        expect(assertReplicaMember("10.0.0.4:27017")).toBe("10.0.0.4:27017");
        expect(assertReplicaMember("[2001:db8::4]:27017")).toBe("[2001:db8::4]:27017");

        for (const bad of ["mongo4", "mongo4:0", "mongo4:70000", "mongo4;rm -rf /:27017", "", "host:abc"]) {
            try {
                assertReplicaMember(bad);
                throw new Error(`expected ${JSON.stringify(bad)} to be refused`);
            } catch (err) {
                expect(err).toBeInstanceOf(MdbError);
                expect((err as MdbError).code).toBe("RS_MEMBER_INVALID");
            }
        }
    });

    it("rs.add builds mongosh rs.add('host:port') with the admin credentials, on this host/port", () => {
        const cmd = replicaAddCommand(rsConfig(), "mongo4.example.net:27017");
        expect(cmd.startsWith("mongosh --quiet --host 127.0.0.1 --port 27017")).toBe(true);
        expect(cmd).toContain("--username 'mdb_admin'");
        expect(cmd).toContain("--authenticationDatabase 'admin'");
        expect(cmd).toContain(`--eval 'rs.add("mongo4.example.net:27017")'`);
        // rs.initiate is never replayed by rs.add
        expect(cmd).not.toContain("rs.initiate");
    });

    it("rs.add --force reconfigs with force instead of a plain rs.add", () => {
        const cmd = replicaAddCommand(rsConfig(), "mongo4.example.net:27017", { force: true });
        expect(cmd).toContain("rs.reconfig(c, {force: true})");
        expect(cmd).toContain(`host: "mongo4.example.net:27017"`);
        expect(cmd).toContain("Math.max(...c.members.map(m => m._id)) + 1");
    });

    it("rs.add can target another member through --host / --port", () => {
        const cmd = replicaAddCommand(rsConfig(), "mongo4.example.net:27017", { host: "10.0.0.2", port: 27018 });
        expect(cmd).toContain("--host '10.0.0.2' --port 27018");
    });

    it("rs.remove builds rs.remove('host:port') and refuses the last member", () => {
        const config = rsConfig();
        expect(replicaRemoveCommand(config, "mongo3.example.net:27017")).toContain(
            `--eval 'rs.remove("mongo3.example.net:27017")'`,
        );
        expect(replicaRemoveScript("mongo3.example.net:27017")).toBe('rs.remove("mongo3.example.net:27017")');

        // three members configured → removing one is fine
        expect(() => assertRemovableMember(config, "mongo3.example.net:27017")).not.toThrow();

        // a single-member set → refuse
        config.replicaSet.members = ["mongo1.example.net:27017"];
        try {
            assertRemovableMember(config, "mongo1.example.net:27017");
            throw new Error("expected RS_LAST_MEMBER");
        } catch (err) {
            expect(err).toBeInstanceOf(MdbError);
            expect((err as MdbError).code).toBe("RS_LAST_MEMBER");
        }

        // members empty → the implicit member is this host
        config.replicaSet.members = [];
        config.mongod.bind_ip = "10.0.0.1";
        try {
            assertRemovableMember(config, "10.0.0.1:27017");
            throw new Error("expected RS_LAST_MEMBER");
        } catch (err) {
            expect((err as MdbError).code).toBe("RS_LAST_MEMBER");
        }
    });

    it("rs.stepdown builds rs.stepDown() or rs.stepDown(n)", () => {
        expect(replicaStepdownCommand(rsConfig())).toContain(`--eval 'rs.stepDown()'`);
        expect(replicaStepdownCommand(rsConfig(), { seconds: 60 })).toContain(`--eval 'rs.stepDown(60)'`);
        expect(replicaCommand(rsConfig(), "1+1")).toContain("--eval '1+1'");
    });

    it("rs.status prints a JSON line that parseReplicaStatus reads back", () => {
        const cmd = replicaStatusCommand(rsConfig());
        expect(cmd).toContain("rs.status()");
        expect(cmd).toContain("stateStr");
        expect(replicaStatusScript()).toContain("health: m.health");

        const output = [
            "rs0 [direct: primary] test> ",
            `{"set":"rs0","members":[{"name":"mongo1:27017","state":"PRIMARY","health":1},{"name":"mongo2:27017","state":"SECONDARY","health":1},{"name":"mongo3:27017","state":"(not reachable/healthy)","health":0}]}`,
        ].join("\n");
        const status = parseReplicaStatus(output)!;
        expect(status.set).toBe("rs0");
        expect(status.members).toEqual([
            { name: "mongo1:27017", state: "PRIMARY", health: 1 },
            { name: "mongo2:27017", state: "SECONDARY", health: 1 },
            { name: "mongo3:27017", state: "(not reachable/healthy)", health: 0 },
        ]);
        expect(parseReplicaStatus("Error: not running with --replSet")).toBeNull();
    });

    it("uses $MDB_ADMIN_PASSWORD at run time when the config has no password", () => {
        const config = rsConfig();
        expect(replicaStatusCommand(config)).toContain(`--password "$MDB_ADMIN_PASSWORD"`);
        config.auth.password = "pw";
        expect(replicaStatusCommand(config)).toContain(`--password 'pw'`);
    });
});
