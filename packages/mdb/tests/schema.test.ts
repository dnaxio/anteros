import { afterAll, describe, it, expect } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
    CONFIG_KEYS,
    DESTINATION_KEYS,
    SCHEMA_DRAFT,
    SCHEMA_FILE,
    SCHEMA_ID,
    SCHEMA_REF,
    defaultConfig,
    defaultDestination,
    formatConfig,
    parseConfig,
    setConfigValue,
    writeConfig,
    type ConfigKey,
} from "../lib/config";
import { CONFIG_DESCRIPTIONS, DESTINATION_DESCRIPTIONS, configSchema, writeSchema, type JsonSchema } from "../lib/schema";

const tmp = await mkdtemp(join(tmpdir(), "mdb-schema-"));
afterAll(async () => {
    await rm(tmp, { recursive: true, force: true });
});

/**
 * A tiny JSON Schema validator (type / enum / pattern / minimum / maximum /
 * items / properties / additionalProperties) — enough to check the schema
 * against real configs without adding a dependency.
 */
function validate(value: unknown, schema: JsonSchema, path = ""): string[] {
    const errors: string[] = [];
    const types: string[] = Array.isArray(schema.type) ? schema.type : schema.type ? [schema.type] : [];

    if (types.length) {
        const actual =
            value === null ? "null" : Array.isArray(value) ? "array" : Number.isInteger(value) ? "integer" : typeof value;
        const ok = types.some((t) => t === actual || (t === "number" && typeof value === "number"));
        if (!ok) return [`${path || "$"} must be ${types.join("|")} (got ${actual})`];
    }
    if (schema.enum && !schema.enum.includes(value as never)) {
        errors.push(`${path || "$"} must be one of ${schema.enum.join(", ")}`);
    }
    if (schema.pattern && typeof value === "string" && !new RegExp(schema.pattern).test(value)) {
        errors.push(`${path || "$"} must match ${schema.pattern}`);
    }
    if (typeof value === "number") {
        if (schema.minimum !== undefined && value < schema.minimum) errors.push(`${path} must be >= ${schema.minimum}`);
        if (schema.maximum !== undefined && value > schema.maximum) errors.push(`${path} must be <= ${schema.maximum}`);
    }
    if (Array.isArray(value) && schema.items) {
        value.forEach((item, i) => errors.push(...validate(item, schema.items, `${path}[${i}]`)));
    }
    if (value && typeof value === "object" && !Array.isArray(value)) {
        const record = value as Record<string, unknown>;
        for (const [key, entry] of Object.entries(record)) {
            const child = schema.properties?.[key];
            if (child) {
                errors.push(...validate(entry, child, `${path}.${key}`));
            } else if (schema.additionalProperties === false) {
                errors.push(`${path}.${key} is not allowed (additionalProperties: false)`);
            } else if (schema.additionalProperties && typeof schema.additionalProperties === "object") {
                errors.push(...validate(entry, schema.additionalProperties, `${path}.${key}`));
            }
        }
    }
    return errors;
}

describe("mdb config — the JSON Schema", () => {
    it("is draft 2020-12 with an $id and the $schema property", () => {
        const schema = configSchema();
        expect(schema.$schema).toBe(SCHEMA_DRAFT);
        expect(schema.$id).toBe(SCHEMA_ID);
        expect(schema.type).toBe("object");
        expect(schema.additionalProperties).toBe(false);
        expect(schema.properties.$schema).toEqual({ type: "string", description: expect.any(String) });
    });

    it("declares one property per CONFIG_KEYS key, plus the free setParameter table", () => {
        const schema = configSchema();
        const keys = Object.keys(CONFIG_KEYS) as ConfigKey[];
        for (const key of keys) {
            const [section, name] = key.split(".") as [string, string];
            const prop = schema.properties[section]?.properties?.[name];
            expect(prop, `missing schema for ${key}`).toBeDefined();
            expect(prop.description, `missing description for ${key}`).toBe(CONFIG_DESCRIPTIONS[key]);
        }
        expect(schema.properties.mongod.properties.setParameter.type).toBe("object");
        expect(schema.properties.mongod.properties.setParameter.additionalProperties).toBeDefined();

        // `backup.destination` is an ARRAY — every item carries one property per DESTINATION_KEYS field
        const destination = schema.properties.backup.properties.destination;
        expect(destination.type).toBe("array");
        expect(destination.default).toEqual([]);
        expect(destination.items.type).toBe("object");
        expect(destination.items.additionalProperties).toBe(false);
        expect(Object.keys(destination.items.properties).sort()).toEqual(Object.keys(DESTINATION_KEYS).sort());
        for (const field of Object.keys(DESTINATION_KEYS) as (keyof typeof DESTINATION_KEYS)[]) {
            expect(destination.items.properties[field].description, `missing description for backup.destination.${field}`).toBe(
                DESTINATION_DESCRIPTIONS[field],
            );
            expect(destination.items.properties[field].default).toEqual((defaultDestination() as any)[field]);
        }

        // no phantom property in the schema
        let schemaCount = 0;
        for (const [name, section] of Object.entries(schema.properties as Record<string, JsonSchema>)) {
            if (name === "$schema") continue;
            schemaCount += Object.keys(section.properties ?? {}).length;
        }
        expect(schemaCount).toBe(keys.length + 2); // + setParameter + backup.destination
    });

    it("carries the default of every key", () => {
        const schema = configSchema();
        const defaults = defaultConfig() as any;
        for (const key of Object.keys(CONFIG_KEYS) as ConfigKey[]) {
            const [section, name] = key.split(".") as [string, string];
            expect(schema.properties[section].properties[name].default).toEqual(defaults[section][name]);
        }
    });

    it("the default config validates — and the schema catches a bad value / unknown key", () => {
        const schema = configSchema();
        expect(validate(JSON.parse(formatConfig(defaultConfig())), schema)).toEqual([]);

        // values the schema describes
        const bad = JSON.parse(formatConfig(defaultConfig()));
        bad.mongod.port = 70000;
        expect(validate(bad, schema).join("\n")).toContain("/mongod/port must be <= 65535".replace(/\//g, "."));

        const unknown = JSON.parse(formatConfig(defaultConfig()));
        unknown.nope = 1;
        unknown.mongod.nope = 1;
        const errors = validate(unknown, schema).join("\n");
        expect(errors).toContain(".nope is not allowed");
        expect(errors).toContain(".mongod.nope is not allowed");

        const enumBad = JSON.parse(formatConfig(defaultConfig()));
        enumBad.install.edition = "mariadb";
        expect(validate(enumBad, schema).join("\n")).toContain("edition must be one of mongodb, percona");
    });

    it("a fully configured config validates (percona, replica set, tls, psmdb, deploy…)", () => {
        const config = defaultConfig();
        const set = (key: string, value: unknown) => setConfigValue(config, key, value as never);
        set("install.edition", "percona");
        set("install.version", "8.3");
        set("mongod.setParameter.storage.oplogSizeMB", 10240);
        set("mongod.setParameter.logComponentVerbosity", '{"verbosity":1}');
        set("tls.mode", "requireTLS");
        set("tls.certificateKeyFile", "/etc/ssl/mongo.pem");
        set("auth.enabled", true);
        set("auth.password", "x");
        set("firewall.enabled", true);
        set("firewall.allow", "10.0.0.0/8,192.168.1.0/24");
        set("replicaSet.name", "rs0");
        set("replicaSet.keyFile", "/etc/mongodb/keyfile");
        set("replicaSet.members", "mongo1.example.net:27017,mongo2.example.net:27017,[::1]:27017");
        set("backup.enabled", true);
        set("backup.schedule", "monthly:last");
        set("backup.time", "02:30");
        set("backup.keep", 12);
        set("backup.host", "db.example.com:27018");
        set("backup.hot", true);
        set("psmdb.auditDestination", "file");
        set("psmdb.auditPath", "/var/log/psmdb/audit.json");
        set("psmdb.auditFilter", '{"users.user":"tim"}');
        set("psmdb.ldapServers", "ldap.example.com:389,ldap2.example.com:389");
        set("psmdb.ldapTransportSecurity", "tls");
        set("psmdb.kerberosKeytab", "/etc/mongodb.keytab");
        set("psmdb.awsIam", true);
        set("psmdb.awsStsHost", "sts.example.com");
        set("deploy.hosts", "root@mongo1.example.net:22,mongo2.example.net");
        set("deploy.identityFile", "/root/.ssh/mongodb");
        set("state.path", "/var/lib/mdb/mdb.duckdb");
        set("encryption.enabled", true);
        set("encryption.type", "vault");
        set("encryption.vaultServerName", "127.0.0.1");
        set("encryption.vaultTokenFile", "/etc/vault-token");
        set("encryption.vaultSecret", "secret/data/mongodb");

        const errors = validate(JSON.parse(formatConfig(config)), configSchema());
        expect(errors).toEqual([]);
    });

    it("schema and validation agree: a value rejected by `config set` is rejected by the schema", () => {
        const schema = configSchema();
        const samples: Array<[string, string]> = [
            ["mongod.port", "70000"],
            ["install.edition", "mariadb"],
            ["tls.mode", "sometimes"],
            ["backup.schedule", "yearly"],
            ["backup.time", "25:00"],
            ["mongod.bind_ip", "127.0.0.1; rm -rf /".replace("; rm -rf /", "")], // valid — a plain host
            ["backup.host", "db; rm -rf /"],
            ["replicaSet.name", "rs 0"],
            ["deploy.user", "root; id"],
            ["state.path", "relative/path"],
        ];
        for (const [key, value] of samples) {
            let configRejected = false;
            try {
                setConfigValue(defaultConfig(), key, value);
            } catch {
                configRejected = true;
            }
            const valueInFile = value;
            const [section, name] = key.split(".") as [string, string];
            const doc: any = { [section]: { [name]: valueInFile } };
            if (key === "mongod.port") doc[section][name] = Number(value);
            const schemaRejected = validate(doc, schema).length > 0;
            expect(schemaRejected, `schema should reject ${key} = ${value}`).toBe(configRejected);
        }
    });
});

describe("mdb config — the schema file", () => {
    it("writeSchema writes mdb.schema.json next to the config, parseable", async () => {
        const configFile = join(tmp, "sub", "config.json");
        await writeConfig(defaultConfig(), configFile);
        const schemaFile = await writeSchema(configFile);
        expect(schemaFile).toBe(join(tmp, "sub", SCHEMA_FILE));
        const text = await Bun.file(schemaFile).text();
        expect(JSON.parse(text).$id).toBe(SCHEMA_ID);
    });

    it("the shipped mdb.schema.json is up to date with configSchema()", async () => {
        const shipped = await Bun.file(join(import.meta.dir, "..", "mdb.schema.json")).text();
        expect(JSON.parse(shipped)).toEqual(configSchema());
    });

    it("the config's $schema points at the schema file name", () => {
        const doc = JSON.parse(formatConfig(defaultConfig()));
        expect(doc.$schema).toBe(SCHEMA_REF);
        expect(SCHEMA_REF).toBe(`./${SCHEMA_FILE}`);
    });
});
