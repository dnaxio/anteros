import { describe, it, expect } from "bun:test";
import {
    defaultConfig,
    formatConfig,
    getConfigValue,
    parseConfig,
    setConfigValue,
    SETPARAMETER_PREFIX,
    coerceSetParameterCli,
    isValidSetParameterValue,
} from "../lib/config";
import { MdbError } from "../lib/errors";
import { mongodConf } from "../lib/mongodConf";

describe("mongod.setParameter — the free TOML table", () => {
    it("defaults to an empty table and writes nothing into the TOML when empty", () => {
        const config = defaultConfig();
        expect(config.mongod.setParameter).toEqual({});
        expect(formatConfig(config)).not.toContain("setParameter");
    });

    it("parses [mongod.setParameter]: boolean, dotted name in quotes, nested table", () => {
        const config = parseConfig(`
[mongod.setParameter]
diagnosticDataCollectionEnableSystemMetricsDisks = false
"storage.oplogSizeMB" = 10240
textValue = "hello"

[mongod.setParameter.logComponentVerbosity]
verbosity = 1
`);
        expect(config.mongod.setParameter).toEqual({
            diagnosticDataCollectionEnableSystemMetricsDisks: false,
            "storage.oplogSizeMB": 10240,
            textValue: "hello",
            logComponentVerbosity: { verbosity: 1 },
        });
    });

    it("round-trips through JSON — dotted names stay flat keys", () => {
        const config = defaultConfig();
        setConfigValue(config, "mongod.setParameter.storage.oplogSizeMB", 10240);
        setConfigValue(config, "mongod.setParameter.diagnosticDataCollectionEnableSystemMetricsDisks", "false");
        setConfigValue(config, "mongod.setParameter.logComponentVerbosity", '{"verbosity":1,"query":{"verbosity":2}}');

        const text = formatConfig(config);
        const parsed = JSON.parse(text);
        expect(parsed.mongod.setParameter["storage.oplogSizeMB"]).toBe(10240);
        expect(parsed.mongod.setParameter.diagnosticDataCollectionEnableSystemMetricsDisks).toBe(false);
        expect(parsed.mongod.setParameter.logComponentVerbosity).toEqual({ verbosity: 1, query: { verbosity: 2 } });

        expect(parseConfig(text).mongod.setParameter).toEqual(config.mongod.setParameter);
    });

    it("config set on a pointed path: boolean / number / string / object coercion", () => {
        const config = defaultConfig();
        setConfigValue(config, "mongod.setParameter.flag", "true");
        setConfigValue(config, "mongod.setParameter.size", "2048");
        setConfigValue(config, "mongod.setParameter.ratio", "0.25");
        setConfigValue(config, "mongod.setParameter.name", "hello");
        setConfigValue(config, "mongod.setParameter.zero", "0");

        expect(config.mongod.setParameter).toEqual({
            flag: true,
            size: 2048,
            ratio: 0.25,
            name: "hello",
            zero: 0,
        });

        expect(coerceSetParameterCli("false")).toBe(false);
        expect(coerceSetParameterCli("-3")).toBe(-3);
        expect(() => coerceSetParameterCli("{ not json }")).toThrow(MdbError);
    });

    it("config get reads a pointed path — and undefined when absent", () => {
        const config = defaultConfig();
        setConfigValue(config, "mongod.setParameter.storage.oplogSizeMB", 10240);
        expect(getConfigValue(config, "mongod.setParameter.storage.oplogSizeMB")).toBe(10240);
        expect(getConfigValue(config, "mongod.setParameter.nope")).toBeUndefined();
        expect(SETPARAMETER_PREFIX).toBe("mongod.setParameter.");
    });

    it("refuses a bad name, an array, null and a non-table section", () => {
        const config = defaultConfig();
        for (const bad of ["foo;bar", "1stNumber", "foo bar", "foo-bar", ""]) {
            expect(() => setConfigValue(config, `mongod.setParameter.${bad}`, 1)).toThrow(MdbError);
        }
        expect(() => setConfigValue(config, "mongod.setParameter.foo", "[1,2]")).toThrow(/must be a boolean/);
        expect(() => setConfigValue(config, "mongod.setParameter.foo", "null")).toThrow(/must be a boolean/);
        expect(() => parseConfig(`[mongod]\nsetParameter = "x"`)).toThrow(/must be a table/);
        expect(() => parseConfig(`[mongod.setParameter]\nfoo = [1, 2]`)).toThrow(/must be a boolean/);

        expect(isValidSetParameterValue(true)).toBe(true);
        expect(isValidSetParameterValue(1.5)).toBe(true);
        expect(isValidSetParameterValue("x")).toBe(true);
        expect(isValidSetParameterValue({ a: { b: 1 } })).toBe(true);
        expect(isValidSetParameterValue([1])).toBe(false);
        expect(isValidSetParameterValue(null)).toBe(false);
        expect(isValidSetParameterValue(new Date())).toBe(false);
    });
});

describe("mongod.setParameter — rendered into mongod.conf", () => {
    it("writes every entry under setParameter", () => {
        const config = defaultConfig();
        setConfigValue(config, "mongod.setParameter.diagnosticDataCollectionEnableSystemMetricsDisks", false);
        setConfigValue(config, "mongod.setParameter.storage.oplogSizeMB", 10240);

        const yaml = mongodConf(config);
        expect(yaml).toContain("setParameter:");
        expect(yaml).toContain("  diagnosticDataCollectionEnableSystemMetricsDisks: false");
        expect(yaml).toContain("  storage.oplogSizeMB: 10240");
    });

    it("merges with what [psmdb] writes (authenticationMechanisms stays)", () => {
        const config = defaultConfig();
        config.install.edition = "percona";
        config.awsIam.enabled = true;
        setConfigValue(config, "mongod.setParameter.storage.oplogSizeMB", 10240);

        const yaml = mongodConf(config);
        expect(yaml).toContain("  authenticationMechanisms: MONGODB-AWS");
        expect(yaml).toContain("  storage.oplogSizeMB: 10240");
    });

    it("a key already set by [psmdb] is a conflict, not a silent overwrite", () => {
        const config = defaultConfig();
        config.install.edition = "percona";
        config.awsIam.enabled = true;
        setConfigValue(config, "mongod.setParameter.authenticationMechanisms", "PLAIN");

        try {
            mongodConf(config);
            throw new Error("should have thrown");
        } catch (err: any) {
            expect(err).toBeInstanceOf(MdbError);
            expect(err.code).toBe("SETPARAMETER_CONFLICT");
            expect(err.message).toContain("authenticationMechanisms");
        }
    });

    it("nothing is written when the table is empty", () => {
        expect(mongodConf(defaultConfig())).not.toContain("setParameter");
    });
});
