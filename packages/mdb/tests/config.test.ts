import { describe, it, expect, afterAll } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdir, rm, mkdtemp } from "node:fs/promises";
import {
    PROJECT_CONFIG_FILE,
    SCHEMA_REF,
    configPath,
    findProjectConfig,
    isMdbConfigFile,
    projectConfigPath,
    defaultConfig,
    formatConfig,
    getConfigValue,
    parseConfig,
    readConfig,
    setConfigValue,
    writeConfig,
} from "../lib/config";

const dir = await mkdtemp(join(tmpdir(), "mdb-config-"));
// a clean tree for the project-discovery tests — `dir` itself holds config.json files written
// by the other tests, which would be found while walking up
const projRoot = await mkdtemp(join(tmpdir(), "mdb-proj-"));
afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
    await rm(projRoot, { recursive: true, force: true });
    delete process.env.MDB_CONFIG;
});

describe("mdb config — JSON with $schema", () => {
    it("exposes the defaults as JSON, $schema first", () => {
        const text = formatConfig(defaultConfig());
        const parsed = JSON.parse(text);
        expect(Object.keys(parsed)[0]).toBe("$schema");
        expect(parsed.$schema).toBe(SCHEMA_REF);
        expect(parsed.install.version).toBe("8.0");
        expect(parsed.service.name).toBe("mongod");
        expect(parsed.mongod.port).toBe(27017);
        expect(parsed.mongod.bind_ip).toBe("127.0.0.1");
        expect(parsed.mongod.dbpath).toBe("/var/lib/mongodb");
        expect(text.endsWith("\n")).toBe(true);
    });

    it("round-trips through JSON", () => {
        const config = defaultConfig();
        config.install.version = "8.3";
        config.mongod.port = 27018;
        expect(parseConfig(formatConfig(config))).toEqual(config);
    });

    it("ignores $schema on read, fills the missing keys with defaults", () => {
        const config = parseConfig(JSON.stringify({ $schema: "./mdb.schema.json", mongod: { port: 27020 } }));
        expect(config.mongod.port).toBe(27020);
        expect(config.mongod.bind_ip).toBe("127.0.0.1");
        expect(config.install.version).toBe("8.0");
    });

    it("still reads a legacy TOML config", () => {
        const config = parseConfig('[mongod]\nport = 27021\n');
        expect(config.mongod.port).toBe(27021);
    });

    it("refuses an unknown section or key, and invalid JSON or TOML", () => {
        expect(() => parseConfig(JSON.stringify({ nope: { x: 1 } }))).toThrow(/Unknown config section/);
        expect(() => parseConfig(JSON.stringify({ mongod: { foo: 1 } }))).toThrow(/Unknown config key/);
        expect(() => parseConfig("{ not json ")).toThrow(/Invalid JSON/);
        expect(() => parseConfig("[mongod]\nfoo = 1\n")).toThrow(/Unknown config key/);
        expect(() => parseConfig("this is not toml =")).toThrow(/Invalid TOML/);
    });

    it("validates on set: version 8.0 or 8.3 only, port 1..65535", () => {
        const config = defaultConfig();
        setConfigValue(config, "install.version", "8.3");
        expect(config.install.version).toBe("8.3");
        setConfigValue(config, "install.version", "8");
        expect(config.install.version).toBe("8.0");
        expect(() => setConfigValue(config, "install.version", "8.0.9")).toThrow(/supported versions: 8.0, 8.3/);
        expect(() => setConfigValue(config, "install.version", "7.0")).toThrow(/8.0, 8.3/);
        expect(() => setConfigValue(config, "mongod.port", "70000")).toThrow(/1 and 65535/);
        expect(() => setConfigValue(config, "mongod.nope", "x")).toThrow(/Unknown config key/);
    });

    it("`get` reads a dotted key", () => {
        const config = defaultConfig();
        expect(getConfigValue(config, "mongod.port")).toBe(27017);
        expect(getConfigValue(config, "install.version")).toBe("8.0");
        expect(() => getConfigValue(config, "nope.nope")).toThrow(/Unknown config key/);
    });

    it("reads a missing file as defaults, writes and reads back", async () => {
        const file = join(dir, "config.json");
        const missing = await readConfig(file);
        expect(missing.exists).toBe(false);
        expect(missing.config).toEqual(defaultConfig());

        const config = defaultConfig();
        config.install.version = "8.3";
        config.mongod.port = 27030;
        await writeConfig(config, file);

        const loaded = await readConfig(file);
        expect(loaded.exists).toBe(true);
        expect(loaded.config).toEqual(config);
        expect(loaded.text).toContain('"port": 27030');
        expect(loaded.text).toContain('"$schema"');
    });

    it("falls back to a legacy config.toml when config.json is missing", async () => {
        const home = join(dir, "legacy-home");
        const file = join(home, "mdb", "config.toml");
        await Bun.write(file, '[mongod]\nport = 27040\n');
        const before = process.env.XDG_CONFIG_HOME;
        process.env.XDG_CONFIG_HOME = home;
        try {
            const loaded = await readConfig();
            expect(loaded.exists).toBe(true);
            expect(loaded.path).toBe(file);
            expect(loaded.config.mongod.port).toBe(27040);
        } finally {
            if (before === undefined) delete process.env.XDG_CONFIG_HOME;
            else process.env.XDG_CONFIG_HOME = before;
        }
    });

    it("finds a project-local config.json from the current directory upwards", async () => {
        expect(PROJECT_CONFIG_FILE).toBe("config.json");
        const root = join(projRoot, "project", "a");
        const deep = join(root, "b", "c");
        await Bun.write(join(root, PROJECT_CONFIG_FILE), "{}");
        await mkdir(deep, { recursive: true });

        expect(findProjectConfig(deep)).toBe(join(root, PROJECT_CONFIG_FILE));
        expect(findProjectConfig(root)).toBe(join(root, PROJECT_CONFIG_FILE));
        // no file above → null (and projectConfigPath is the file in that directory)
        expect(findProjectConfig(join(projRoot, "project"))).toBeNull();
        expect(projectConfigPath(deep)).toBe(join(deep, PROJECT_CONFIG_FILE));
    });

    it("skips a config.json that is not an mdb config (another tool's) while walking up", async () => {
        const root = join(projRoot, "alien", "a");
        const deep = join(root, "b");
        await mkdir(deep, { recursive: true });
        // something else's config.json at the root — not mdb keys, no mdb $schema
        await Bun.write(join(root, "config.json"), JSON.stringify({ name: "other-tool", dependencies: { x: "1" } }));
        expect(isMdbConfigFile(join(root, "config.json"))).toBe(false);
        expect(findProjectConfig(deep)).toBeNull();

        // an mdb-looking one above it is still found
        await Bun.write(join(projRoot, "alien", "config.json"), "{}");
        expect(findProjectConfig(deep)).toBe(join(projRoot, "alien", "config.json"));
        // and a $schema pointing at mdb.schema.json is enough
        await Bun.write(join(root, "config.json"), JSON.stringify({ $schema: "./mdb.schema.json", custom: true }));
        expect(isMdbConfigFile(join(root, "config.json"))).toBe(true);
        expect(findProjectConfig(deep)).toBe(join(root, "config.json"));
    });

    it("a project config.json wins over the XDG path but not over --config / MDB_CONFIG", async () => {
        const home = join(projRoot, "proj-dir");
        await mkdir(join(home, "sub"), { recursive: true });
        await Bun.write(join(home, PROJECT_CONFIG_FILE), "{}");

        const beforeXdg = process.env.XDG_CONFIG_HOME;
        const beforeCwd = process.cwd();
        process.env.XDG_CONFIG_HOME = join(dir, "xdg-empty");
        delete process.env.MDB_CONFIG;
        try {
            process.chdir(join(home, "sub"));
            expect(configPath()).toBe(join(home, PROJECT_CONFIG_FILE));
            expect(configPath("/tmp/explicit.json")).toBe("/tmp/explicit.json");
            process.env.MDB_CONFIG = "/tmp/env.json";
            expect(configPath()).toBe("/tmp/env.json");
        } finally {
            delete process.env.MDB_CONFIG;
            process.chdir(beforeCwd);
            if (beforeXdg === undefined) delete process.env.XDG_CONFIG_HOME;
            else process.env.XDG_CONFIG_HOME = beforeXdg;
        }
    });

    it("resolves the path: --config, then MDB_CONFIG, then XDG", () => {
        expect(configPath("/tmp/x.json")).toBe("/tmp/x.json");
        process.env.MDB_CONFIG = "/tmp/env.json";
        expect(configPath()).toBe("/tmp/env.json");
        delete process.env.MDB_CONFIG;
        const before = process.env.XDG_CONFIG_HOME;
        process.env.XDG_CONFIG_HOME = "/tmp/xdg";
        expect(configPath()).toBe("/tmp/xdg/mdb/config.json");
        if (before === undefined) delete process.env.XDG_CONFIG_HOME;
        else process.env.XDG_CONFIG_HOME = before;
    });
});

describe("mdb config — the extra sections and their validation", () => {
    it("defaults cover install, service, mongod, auth, tls, firewall and replicaSet", () => {
        const config = defaultConfig();
        expect(config.install).toEqual({ edition: "mongodb", version: "8.0", pin: false, shell: true, tools: true });
        expect(config.service).toEqual({ name: "mongod", enabled: true, restart: "on-failure" });
        expect(config.mongod.authorization).toBe("disabled");
        expect(config.mongod.maxIncomingConnections).toBe(65536);
        expect(config.mongod.wiredTigerCacheSizeGB).toBe(0);
        expect(config.auth).toEqual({ enabled: false, db: "admin", username: "mdb_admin", password: "" });
        expect(config.tls.mode).toBe("disabled");
        expect(config.firewall).toEqual({ enabled: false, allow: [] });
        expect(config.replicaSet).toEqual({ name: "", keyFile: "", members: [] });
    });

    it("formatConfig round-trips every section through JSON", () => {
        const config = defaultConfig();
        config.install.pin = true;
        config.mongod.wiredTigerCacheSizeGB = 0.5;
        config.mongod.authorization = "enabled";
        config.auth.enabled = true;
        config.auth.password = "s3cret";
        config.tls.mode = "requireTLS";
        config.tls.certificateKeyFile = "/etc/ssl/mongo.pem";
        config.firewall.enabled = true;
        config.firewall.allow = ["10.0.0.0/8", "192.168.0.0/16"];
        config.replicaSet.name = "rs0";
        config.replicaSet.keyFile = "/etc/mongodb/keyfile";

        const text = formatConfig(config);
        const parsed = JSON.parse(text);
        expect(parsed.firewall).toEqual({ enabled: true, allow: ["10.0.0.0/8", "192.168.0.0/16"] });
        expect(parsed.replicaSet.name).toBe("rs0");
        expect(parseConfig(text)).toEqual(config);
    });

    it("accepts booleans and enums as strings on `set`", () => {
        const config = defaultConfig();
        setConfigValue(config, "install.pin", "true");
        setConfigValue(config, "auth.enabled", "yes");
        setConfigValue(config, "mongod.journal", "0");
        setConfigValue(config, "tls.mode", "preferTLS");
        setConfigValue(config, "service.restart", "always");
        setConfigValue(config, "mongod.authorization", "enabled");

        expect(config.install.pin).toBe(true);
        expect(config.auth.enabled).toBe(true);
        expect(config.mongod.journal).toBe(false);
        expect(config.tls.mode).toBe("preferTLS");
        expect(config.service.restart).toBe("always");
        expect(config.mongod.authorization).toBe("enabled");
    });

    it("refuses a bad boolean, a bad enum, a bad number and a bad CIDR", () => {
        const config = defaultConfig();
        expect(() => setConfigValue(config, "install.pin", "maybe")).toThrow(/true or false/);
        expect(() => setConfigValue(config, "tls.mode", "sometimes")).toThrow(/must be one of/);
        expect(() => setConfigValue(config, "mongod.wiredTigerCacheSizeGB", "-1")).toThrow(/>= 0/);
        expect(() => setConfigValue(config, "mongod.maxIncomingConnections", "0")).toThrow(/positive integer/);
        expect(() => setConfigValue(config, "firewall.allow", "10.0.0.0/8; rm -rf /")).toThrow(/IP\/CIDR/);
    });

    it("`firewall.allow` takes a comma-separated list or a TOML array", () => {
        const config = defaultConfig();
        setConfigValue(config, "firewall.allow", "10.0.0.0/8, 192.168.1.0/24");
        expect(config.firewall.allow).toEqual(["10.0.0.0/8", "192.168.1.0/24"]);
        setConfigValue(config, "firewall.allow", ["172.16.0.0/12"]);
        expect(config.firewall.allow).toEqual(["172.16.0.0/12"]);
    });

    it("reads the extra sections from a TOML file", () => {
        const config = parseConfig(`
[install]
pin = true

[auth]
enabled = true
password = "p"

[firewall]
enabled = true
allow = ["10.0.0.0/8"]

[tls]
mode = "allowTLS"
`);
        expect(config.install.pin).toBe(true);
        expect(config.auth.enabled).toBe(true);
        expect(config.firewall.allow).toEqual(["10.0.0.0/8"]);
        expect(config.tls.mode).toBe("allowTLS");
        expect(config.service.name).toBe("mongod"); // untouched → default
    });
});
