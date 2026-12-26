import { describe, it, expect } from "bun:test";
import { defaultConfig, formatConfig, parseConfig, setConfigValue } from "../lib/config";
import { MdbError } from "../lib/errors";
import { mongodConf } from "../lib/mongodConf";
import { psmdbSummary } from "../lib/psmdb";

function percona(withTls = false) {
    const config = defaultConfig();
    config.install.edition = "percona";
    if (withTls) {
        config.tls.mode = "requireTLS";
        config.tls.certificateKeyFile = "/etc/ssl/mongo.pem";
    }
    return config;
}

/** 03 — FIPS (tls.fipsMode → net.tls.FIPSMode). */
describe("tls.fipsMode — FIPS mode (Percona)", () => {
    it("defaults to false and adds nothing to mongod.conf", () => {
        const config = percona(true);
        expect(config.tls.fipsMode).toBe(false);
        expect(formatConfig(config)).toContain('"fipsMode": false');
        const conf = mongodConf(config);
        expect(conf).not.toContain("FIPSMode");
    });

    it("renders net.tls.FIPSMode: true with TLS on, for the percona edition", () => {
        const config = percona(true);
        setConfigValue(config, "tls.fipsMode", "true");
        expect(config.tls.fipsMode).toBe(true);
        const conf = mongodConf(config);
        expect(conf).toContain("FIPSMode: true");
        // still inside net.tls, next to the certificate
        expect(conf).toContain("certificateKeyFile: /etc/ssl/mongo.pem");
    });

    it("refuses fipsMode without TLS — FIPS_TLS_REQUIRED", () => {
        const config = percona(false);
        config.tls.fipsMode = true;
        try {
            mongodConf(config);
            throw new Error("expected FIPS without TLS to be refused");
        } catch (err) {
            expect(err).toBeInstanceOf(MdbError);
            expect((err as MdbError).code).toBe("FIPS_TLS_REQUIRED");
            expect((err as MdbError).message).toContain("tls.mode");
        }
    });

    it("refuses fipsMode on the mongodb edition — PSMDB_EDITION", () => {
        const config = defaultConfig();
        config.tls.mode = "requireTLS";
        config.tls.certificateKeyFile = "/etc/ssl/mongo.pem";
        config.tls.fipsMode = true;
        expect(config.install.edition).toBe("mongodb");
        try {
            mongodConf(config);
            throw new Error("expected FIPS on mongodb edition to be refused");
        } catch (err) {
            expect(err).toBeInstanceOf(MdbError);
            expect((err as MdbError).code).toBe("PSMDB_EDITION");
            expect((err as MdbError).message).toContain("Percona Server for MongoDB");
        }
    });

    it("round-trips tls.fipsMode through JSON", () => {
        const config = percona(true);
        setConfigValue(config, "tls.fipsMode", true);
        const back = parseConfig(formatConfig(config));
        expect(back.tls.fipsMode).toBe(true);
        expect(back.tls.mode).toBe("requireTLS");
    });
});

/** 04 — File copy based initial sync (replicaSet.initialSyncMethod). */
describe("replicaSet.initialSyncMethod — FCBIS (Percona)", () => {
    it("defaults to logical and writes no setParameter", () => {
        const config = percona();
        expect(config.replicaSet.initialSyncMethod).toBe("logical");
        const conf = mongodConf(config);
        expect(conf).not.toContain("initialSyncMethod");
        expect(psmdbSummary(config)).toEqual([]);
    });

    it("fileCopyBased renders setParameter.initialSyncMethod: fileCopyBased", () => {
        const config = percona();
        setConfigValue(config, "replicaSet.initialSyncMethod", "fileCopyBased");
        const conf = mongodConf(config);
        expect(conf).toContain("setParameter:");
        expect(conf).toContain("initialSyncMethod: fileCopyBased");
        expect(psmdbSummary(config)).toContain("Initial sync: fileCopyBased (FCBIS)");
    });

    it("refuses anything outside the enum", () => {
        for (const bad of ["filecopy", "FCBIS", "", "logical,fileCopyBased"]) {
            try {
                setConfigValue(defaultConfig(), "replicaSet.initialSyncMethod", bad);
                throw new Error(`expected ${JSON.stringify(bad)} to be rejected`);
            } catch (err) {
                expect(err).toBeInstanceOf(MdbError);
                expect((err as MdbError).code).toBe("CONFIG_INVALID");
            }
        }
    });

    it("is refused on the mongodb edition — PSMDB_EDITION", () => {
        const config = defaultConfig();
        config.replicaSet.initialSyncMethod = "fileCopyBased";
        try {
            mongodConf(config);
            throw new Error("expected FCBIS on mongodb edition to be refused");
        } catch (err) {
            expect(err).toBeInstanceOf(MdbError);
            expect((err as MdbError).code).toBe("PSMDB_EDITION");
            expect((err as MdbError).message).toContain("initialSyncMethod=fileCopyBased");
        }
    });

    it("round-trips through JSON and keeps the default for a legacy config.toml", () => {
        const config = percona();
        setConfigValue(config, "replicaSet.initialSyncMethod", "fileCopyBased");
        expect(parseConfig(formatConfig(config)).replicaSet.initialSyncMethod).toBe("fileCopyBased");
        expect(parseConfig(`[psmdb]\nawsIam = false\n`).replicaSet.initialSyncMethod).toBe("logical");
    });

    it("does not collide with an explicit mongod.setParameter.initialSyncMethod", () => {
        const config = percona();
        config.replicaSet.initialSyncMethod = "fileCopyBased";
        config.mongod.setParameter = { initialSyncMethod: "logical" };
        try {
            mongodConf(config);
            throw new Error("expected SETPARAMETER_CONFLICT");
        } catch (err) {
            expect(err).toBeInstanceOf(MdbError);
            expect((err as MdbError).code).toBe("SETPARAMETER_CONFLICT");
        }
    });
});
