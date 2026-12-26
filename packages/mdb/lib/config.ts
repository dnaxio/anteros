import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { existsSync, readFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { MdbError } from "./errors";
import { MONGO_SERIES, parseEdition, parseMongoVersion, type MongoEdition } from "./versions";
import { parseBackupSchedule, parseBackupTime } from "./backup";

/**
 * `mdb` configuration — one **JSON** file with a `$schema` for editor completion.
 *
 *   ~/.config/mdb/config.json      (`$XDG_CONFIG_HOME`, `MDB_CONFIG` or `--config`)
 *   ~/.config/mdb/mdb.schema.json  the JSON Schema the config points at
 *
 * ```jsonc
 * {
 *   "$schema": "./mdb.schema.json",
 *   "install":    { "edition": "mongodb", "version": "8.0", "aptHold": false, "shell": true, "tools": true },
 *   "service":    { "name": "mongod", "enabled": true, "restart": "on-failure" },
 *   "mongod":     { "port": 27017, "bindIp": "127.0.0.1", "dbPath": "/var/lib/mongodb", …,
 *                   "storageEngine": "wiredTiger", "setParameter": { "storage.oplogSizeMB": 10240 } },
 *   "auth":       { "enabled": false, "db": "admin", "username": "mdb_admin", "password": "" },
 *   "tls":        { "mode": "disabled", "certificateKeyFile": "", "caFile": "" },
 *   "firewall":   { "enabled": false, "allow": [] },
 *   "encryption": { "enabled": false, "type": "keyfile", … },            // Percona only
 *   "replicaSet": { "name": "", "keyFile": "", "members": [] },
 *   "audit":      { "destination": "", "format": "JSON", "path": "", "filter": "" },   // Percona only
 *   "profiling":  { "mode": "off", "slowOpThresholdMs": 100, "rateLimit": 0 },         // Percona only
 *   "ldap":       { "servers": "", "transportSecurity": "none", … },                   // Percona only
 *   "kerberos":   { "keytab": "" },                                                    // Percona only
 *   "awsIam":     { "enabled": false, "stsHost": "" },                                 // Percona only
 *   "backup":     { "enabled": false, "schedule": "weekly:sun", "time": "03:00", … },
 *   "state":      { "path": "" },                                        // DuckDB journal
 *   "deploy":     { "hosts": [], "user": "", "port": 22, … }
 * }
 * ```
 *
 * Every key, its type, bounds, default and description live in `CONFIG_KEYS` +
 * `defaultConfig()` — `lib/schema.ts` derives the JSON Schema from them.
 *
 * Read with `JSON.parse`, written with `JSON.stringify` (the `$schema` key is ignored
 * on read). A legacy `config.toml` is still read when `config.json` is absent.
 */

export type DestinationType = "sftp" | "s3";

/** One element of `backup.destination` — a place the archive is sent after the dump (SFTP or S3). */
export type DestinationConfig = {
    type: DestinationType;
    host: string;
    port: number;
    user: string;
    identityFile: string;
    password: string;
    directory: string;
    bucket: string;
    region: string;
    endpoint: string;
    accessKeyId: string;
    secretAccessKey: string;
    prefix: string;
    forcePathStyle: boolean;
};

export type MdbConfig = {
    install: { edition: MongoEdition; version: string; aptHold: boolean; shell: boolean; tools: boolean };
    service: { name: string; enabled: boolean; restart: "no" | "on-failure" | "always" };
    mongod: {
        port: number;
        bindIp: string;
        dbPath: string;
        logPath: string;
        logAppend: boolean;
        logRotate: "rename" | "reopen";
        journal: boolean;
        wiredTigerCacheSizeGB: number;
        maxIncomingConnections: number;
        /** Percona: `inMemory` = Percona Memory Engine (default `wiredTiger`). */
        storageEngine: "wiredTiger" | "inMemory";
        inMemorySizeGB: number;
        /** Percona: hide client data in the log (`security.redactClientLogData`). */
        redactClientLogData: boolean;
        /** Free table → `setParameter` in mongod.conf (one key per server parameter). */
        setParameter: Record<string, unknown>;
    };
    auth: { enabled: boolean; db: string; username: string; password: string };
    tls: {
        mode: "disabled" | "allowTLS" | "preferTLS" | "requireTLS";
        certificateKeyFile: string;
        caFile: string;
        fipsMode: boolean;
        /** `auto` → `mdb install` generates the certificates; `manual` → you provide them. */
        generate: "manual" | "auto";
        /** Where the generated certificates live. */
        dir: string;
        /** Validity of the generated certificates, in days. */
        days: number;
    };
    firewall: { enabled: boolean; allow: string[] };
    encryption: {
        enabled: boolean;
        type: "keyfile" | "kmip" | "vault";
        keyFile: string;
        kmipServerName: string;
        kmipPort: number;
        kmipServerCAFile: string;
        kmipClientCertificateFile: string;
        vaultServerName: string;
        vaultPort: number;
        vaultTokenFile: string;
        vaultSecret: string;
    };
    replicaSet: { name: string; keyFile: string; members: string[]; initialSyncMethod: "logical" | "fileCopyBased" };
    /** Percona: audit log (`auditLog` block). `destination: ""` = off. */
    audit: { destination: "" | "console" | "file" | "syslog"; format: "JSON" | "BSON"; path: string; filter: string };
    /** Percona: slow-query profiler (`operationProfiling` block). `mode: "off"` = off. */
    profiling: { mode: "off" | "slowOp" | "all"; slowOpThresholdMs: number; rateLimit: number };
    /** Percona: LDAP authentication (and authorization). `servers: ""` = off. */
    ldap: {
        servers: string;
        transportSecurity: "none" | "tls";
        queryUser: string;
        queryPassword: string;
        userToDNMapping: string;
        authzQueryTemplate: string;
    };
    /** Percona: Kerberos (GSSAPI). `keytab: ""` = off. */
    kerberos: { keytab: string };
    /** Percona: AWS IAM authentication (MONGODB-AWS). */
    awsIam: { enabled: boolean; stsHost: string };
    backup: {
        enabled: boolean;
        schedule: string;
        time: string;
        directory: string;
        keep: number;
        compress: boolean;
        hot: boolean;
        host: string;
        port: number;
        username: string;
        password: string;
        authDb: string;
        /** Where the archive is sent after a successful dump — an array of destinations (empty = local only). */
        destination: DestinationConfig[];
    };
    state: { path: string };
    deploy: {
        hosts: string[];
        user: string;
        port: number;
        identityFile: string;
        keyFile: string;
        remoteConfig: string;
        remoteCommand: string;
        parallel: boolean;
        /** Install bun + the mdb package on a host where `mdb` is missing (before touching it). */
        bootstrap: boolean;
        /** The npm package installed on a host during the bootstrap (`@anteros/mdb`, or a pinned `@anteros/mdb@0.0.1`). */
        package: string;
    };
};

const TLS_MODES = ["disabled", "allowTLS", "preferTLS", "requireTLS"] as const;
const RESTART_MODES = ["no", "on-failure", "always"] as const;
const LOG_ROTATE_MODES = ["rename", "reopen"] as const;
const INITIAL_SYNC_METHODS = ["logical", "fileCopyBased"] as const;
const TLS_GENERATE_MODES = ["manual", "auto"] as const;
export const DESTINATION_TYPES = ["sftp", "s3"] as const;
const ENCRYPTION_TYPES = ["keyfile", "kmip", "vault"] as const;
const STORAGE_ENGINES = ["wiredTiger", "inMemory"] as const;
const AUDIT_DESTINATIONS = ["console", "file", "syslog"] as const;
const AUDIT_FORMATS = ["JSON", "BSON"] as const;
const PROFILING_MODES = ["off", "slowOp", "all"] as const;
const LDAP_TRANSPORT = ["none", "tls"] as const;
/** A host name, an IPv4/IPv6 literal, an optional :port — never a shell metacharacter. */
const HOST_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*(:[0-9]{1,5})?$|^[0-9a-fA-F:]+$/;
/** A plain IP or CIDR — no shell metacharacter can pass this. */
const CIDR_PATTERN = /^(\d{1,3}(\.\d{1,3}){3}|[0-9a-fA-F:]+)(\/\d{1,3})?$/;

/** `mongod.setParameter.<name>` — the one free path outside `CONFIG_KEYS` (a server parameter name). */
export const SETPARAMETER_PREFIX = "mongod.setParameter.";
/** A MongoDB server parameter name — letters, digits, `.` and `_`, starting with a letter. */
export const SETPARAMETER_NAME_RE = /^[A-Za-z][A-Za-z0-9._]*$/;

/** A setParameter value: boolean, finite number, string, or a nested document of those (no array/null/date). */
export function isValidSetParameterValue(value: unknown): boolean {
    if (typeof value === "boolean" || typeof value === "string") return true;
    if (typeof value === "number") return Number.isFinite(value);
    if (isPlain(value)) {
        const proto = Object.getPrototypeOf(value);
        // a real document only — a Date/RegExp/class instance has no place in setParameter
        if (proto !== Object.prototype && proto !== null) return false;
        return Object.values(value).every(isValidSetParameterValue);
    }
    return false;
}

/** Assign one `setParameter` entry after validating its name and value. */
export function setSetParameterEntry(target: Record<string, unknown>, name: string, value: unknown): void {
    if (!SETPARAMETER_NAME_RE.test(name)) {
        throw new MdbError(
            `Invalid setParameter name '${name}' — letters, digits, '.' and '_', starting with a letter (e.g. storage.oplogSizeMB)`,
            "CONFIG_INVALID",
        );
    }
    if (!isValidSetParameterValue(value)) {
        throw new MdbError(
            `setParameter '${name}' must be a boolean, a number, a string or a nested table (got ${Array.isArray(value) ? "an array" : typeof value})`,
            "CONFIG_INVALID",
        );
    }
    target[name] = value;
}

/** Coerce a CLI string to the setParameter value it represents: true/false, a number, JSON object, or a string. */
export function coerceSetParameterCli(raw: unknown): unknown {
    if (typeof raw !== "string") return raw;
    const text = raw.trim();
    if (text === "true") return true;
    if (text === "false") return false;
    if (text === "null") return null; // → refused by the validator (an array/null has no place in setParameter)
    if (/^-?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/.test(text)) {
        const num = Number(text);
        if (Number.isFinite(num)) return num;
    }
    if ((text.startsWith("{") && text.endsWith("}")) || (text.startsWith("[") && text.endsWith("]"))) {
        try {
            return JSON.parse(text);
        } catch {
            throw new MdbError(`setParameter value looks like JSON but is not valid: ${text}`, "CONFIG_INVALID");
        }
    }
    return raw;
}

/**
 * Dotted keys accepted by `mdb config get/set`, with their validation rule.
 * `enum:a|b` = one of the listed values, `list` = a comma-separated list (or a
 * JSON array in the file).
 */
export const CONFIG_KEYS = {
    "install.edition": "edition",
    "install.version": "version",
    "install.aptHold": "boolean",
    "install.shell": "boolean",
    "install.tools": "boolean",
    "service.name": "string",
    "service.enabled": "boolean",
    "service.restart": `enum:${RESTART_MODES.join("|")}`,
    "mongod.port": "port",
    "mongod.bindIp": "string",
    "mongod.dbPath": "string",
    "mongod.logPath": "string",
    "mongod.logAppend": "boolean",
    "mongod.logRotate": `enum:${LOG_ROTATE_MODES.join("|")}`,
    "mongod.journal": "boolean",
    "mongod.wiredTigerCacheSizeGB": "number",
    "mongod.maxIncomingConnections": "integer",
    "mongod.storageEngine": `enum:${STORAGE_ENGINES.join("|")}`,
    "mongod.inMemorySizeGB": "number",
    "mongod.redactClientLogData": "boolean",
    "auth.enabled": "boolean",
    "auth.db": "string",
    "auth.username": "string",
    "auth.password": "string",
    "tls.mode": `enum:${TLS_MODES.join("|")}`,
    "tls.certificateKeyFile": "string",
    "tls.caFile": "string",
    "tls.fipsMode": "boolean",
    "tls.generate": `enum:${TLS_GENERATE_MODES.join("|")}`,
    "tls.dir": "path",
    "tls.days": "count",
    "firewall.enabled": "boolean",
    "firewall.allow": "cidrlist",
    "encryption.enabled": "boolean",
    "encryption.type": `enum:${ENCRYPTION_TYPES.join("|")}`,
    "encryption.keyFile": "optionalpath",
    "encryption.kmipServerName": "string",
    "encryption.kmipPort": "port",
    "encryption.kmipServerCAFile": "string",
    "encryption.kmipClientCertificateFile": "string",
    "encryption.vaultServerName": "string",
    "encryption.vaultPort": "port",
    "encryption.vaultTokenFile": "string",
    "encryption.vaultSecret": "string",
    "replicaSet.name": "rsname",
    "replicaSet.keyFile": "optionalpath",
    "replicaSet.members": "memberlist",
    "replicaSet.initialSyncMethod": `enum:${INITIAL_SYNC_METHODS.join("|")}`,
    "audit.destination": `optenum:${AUDIT_DESTINATIONS.join("|")}`,
    "audit.format": `enum:${AUDIT_FORMATS.join("|")}`,
    "audit.path": "optionalpath",
    "audit.filter": "json",
    "profiling.mode": `enum:${PROFILING_MODES.join("|")}`,
    "profiling.slowOpThresholdMs": "integer0",
    "profiling.rateLimit": "ratelimit",
    "ldap.servers": "hostlist",
    "ldap.transportSecurity": `enum:${LDAP_TRANSPORT.join("|")}`,
    "ldap.queryUser": "string",
    "ldap.queryPassword": "string",
    "ldap.userToDNMapping": "json",
    "ldap.authzQueryTemplate": "string",
    "kerberos.keytab": "optionalpath",
    "awsIam.enabled": "boolean",
    "awsIam.stsHost": "host",
    "backup.enabled": "boolean",
    "backup.schedule": "schedule",
    "backup.time": "time",
    "backup.directory": "path",
    "backup.keep": "count",
    "backup.compress": "boolean",
    "backup.hot": "boolean",
    "backup.host": "host",
    "backup.port": "portfromzero",
    "backup.username": "string",
    "backup.password": "string",
    "backup.authDb": "string",
    "state.path": "optionalpath",
    "deploy.hosts": "sshhosts",
    "deploy.user": "sshuser",
    "deploy.port": "port",
    "deploy.identityFile": "optionalpath",
    "deploy.keyFile": "optionalpath",
    "deploy.remoteConfig": "path",
    "deploy.remoteCommand": "string",
    "deploy.parallel": "boolean",
    "deploy.bootstrap": "boolean",
    "deploy.package": "deploypackage",
} as const;

export type ConfigKey = keyof typeof CONFIG_KEYS;

/**
 * Old key names, still **read** from an existing config (never written back) —
 * the config was unified: mongod.conf's own spelling (`bindIp`, `dbPath`,
 * `logPath`, `logAppend`), `install.aptHold` → `install.aptHold`, and the `psmdb`
 * section split into one section per capability. `mongod.authorization` is
 * handled apart: it is now derived from `auth.enabled`.
 */
export const CONFIG_ALIASES: Record<string, string> = {
    "mongod.bind_ip": "mongod.bindIp",
    "mongod.dbpath": "mongod.dbPath",
    "mongod.logpath": "mongod.logPath",
    "mongod.logappend": "mongod.logAppend",
    "install.pin": "install.aptHold",
    "psmdb.storageEngine": "mongod.storageEngine",
    "psmdb.inMemorySizeGB": "mongod.inMemorySizeGB",
    "psmdb.redactClientLogData": "mongod.redactClientLogData",
    "psmdb.initialSyncMethod": "replicaSet.initialSyncMethod",
    "psmdb.auditDestination": "audit.destination",
    "psmdb.auditFormat": "audit.format",
    "psmdb.auditPath": "audit.path",
    "psmdb.auditFilter": "audit.filter",
    "psmdb.profilingMode": "profiling.mode",
    "psmdb.slowOpThresholdMs": "profiling.slowOpThresholdMs",
    "psmdb.profilingRateLimit": "profiling.rateLimit",
    "psmdb.ldapServers": "ldap.servers",
    "psmdb.ldapTransportSecurity": "ldap.transportSecurity",
    "psmdb.ldapQueryUser": "ldap.queryUser",
    "psmdb.ldapQueryPassword": "ldap.queryPassword",
    "psmdb.ldapUserToDNMapping": "ldap.userToDNMapping",
    "psmdb.ldapAuthzQueryTemplate": "ldap.authzQueryTemplate",
    "psmdb.kerberosKeytab": "kerberos.keytab",
    "psmdb.awsIam": "awsIam.enabled",
    "psmdb.awsStsHost": "awsIam.stsHost",
};

/** A key as written in an old config → the key it means today. */
export function canonicalKey(key: string): string {
    return key in CONFIG_KEYS ? key : (CONFIG_ALIASES[key] ?? key);
}

/**
 * The fields of one `backup.destination` element — `backup.destination` is an
 * **array** of destinations: the dotted path is `backup.destination.<index>.<field>`
 * (`backup.destination.0.type`), or the whole array as JSON (`backup.destination`).
 */
export const DESTINATION_PREFIX = "backup.destination.";
export const DESTINATION_KEYS = {
    type: `enum:${DESTINATION_TYPES.join("|")}`,
    host: "host",
    port: "port",
    user: "sshuser",
    identityFile: "optionalpath",
    password: "string",
    directory: "optionalpath",
    bucket: "s3bucket",
    region: "region",
    endpoint: "optionalurl",
    accessKeyId: "string",
    secretAccessKey: "string",
    prefix: "keyprefix",
    forcePathStyle: "boolean",
} as const;
export type DestinationKey = keyof typeof DESTINATION_KEYS;

/** The defaults of one `backup.destination` element — `type` is `sftp` until you set it. */
export function defaultDestination(): DestinationConfig {
    return {
        type: "sftp",
        host: "",
        port: 22,
        user: "",
        identityFile: "",
        password: "",
        directory: "",
        bucket: "",
        region: "us-east-1",
        endpoint: "",
        accessKeyId: "",
        secretAccessKey: "",
        prefix: "mdb/",
        forcePathStyle: false,
    };
}

/** `backup.destination.<index>` / `backup.destination.<index>.<field>` → `{ index, field? }`, or null. */
export function parseDestinationPath(text: string): { index: number; field?: string } | null {
    if (!text.startsWith(DESTINATION_PREFIX)) return null;
    const m = /^(\d+)(?:\.(.+))?$/.exec(text.slice(DESTINATION_PREFIX.length));
    if (!m) return null;
    return m[2] === undefined ? { index: Number(m[1]) } : { index: Number(m[1]), field: m[2] };
}

function destinationKnownFields(): string {
    return Object.keys(DESTINATION_KEYS)
        .map((f) => `backup.destination.<n>.${f}`)
        .join(", ");
}

/** One destination from an object (and its field values) or a JSON string. */
function coerceDestination(config: MdbConfig, raw: unknown, key: string): DestinationConfig {
    let value: unknown = raw;
    if (typeof raw === "string") {
        const text = raw.trim();
        if (!text) throw new MdbError(`\`${key}\` needs a JSON object of destination fields`, "CONFIG_INVALID");
        try {
            value = JSON.parse(text);
        } catch (err: any) {
            throw new MdbError(`\`${key}\` is not valid JSON — ${err?.message ?? err}`, "CONFIG_INVALID");
        }
    }
    if (!isPlain(value)) throw new MdbError(`\`${key}\` must be an object (one destination)`, "CONFIG_INVALID");
    const dest = defaultDestination();
    const kinds = DESTINATION_KEYS as Record<string, string>;
    for (const [field, entry] of Object.entries(value)) {
        if (!(field in kinds)) throw new MdbError(`Unknown config key '${key}.${field}' — known: ${destinationKnownFields()}`, "CONFIG_UNKNOWN_KEY");
        applyKind(config, dest as unknown as Record<string, unknown>, field, `${key}.${field}`, kinds[field]!, entry);
    }
    return dest;
}

/** The `backup.destination` array from an array (or its JSON string), a single object, or `{type:"none"}` (→ []). */
function coerceDestinationList(config: MdbConfig, raw: unknown, key: string): DestinationConfig[] {
    let value: unknown = raw;
    if (typeof raw === "string") {
        const text = raw.trim();
        if (!text) return [];
        try {
            value = JSON.parse(text);
        } catch (err: any) {
            throw new MdbError(`\`${key}\` is not valid JSON — ${err?.message ?? err}`, "CONFIG_INVALID");
        }
    }
    if (isPlain(value)) {
        // a single destination (legacy form) — `type: "none"` means no destination
        if (value.type === "none" && Object.keys(value).every((k) => k === "type" || k in DESTINATION_KEYS)) return [];
        return [coerceDestination(config, value, `${key}.0`)];
    }
    if (!Array.isArray(value)) {
        throw new MdbError(`\`${key}\` must be an array of destinations (or a single destination object)`, "CONFIG_INVALID");
    }
    return value.map((entry, i) => coerceDestination(config, entry, `${key}.${i}`));
}

const TOML = (Bun as any).TOML as { parse(text: string): any; stringify(value: any): string };

/** The JSON Schema written next to the config — `$schema` of the config points at it. */
export const SCHEMA_FILE = "mdb.schema.json";
export const SCHEMA_REF = "./mdb.schema.json";
export const SCHEMA_ID = "https://mdb.anteros.tool/config.json";
export const SCHEMA_DRAFT = "https://json-schema.org/draft/2020-12/schema";

/** Format of a config text: a JSON object starts with `{`, a legacy TOML file does not. */
export function configFormatOf(text: string): "json" | "toml" {
    return text.replace(/^\uFEFF/, "").trimStart().startsWith("{") ? "json" : "toml";
}

export function defaultConfig(): MdbConfig {
    return {
        install: { edition: "mongodb", version: MONGO_SERIES, aptHold: false, shell: true, tools: true },
        service: { name: "mongod", enabled: true, restart: "on-failure" },
        mongod: {
            port: 27017,
            bindIp: "127.0.0.1",
            dbPath: "/var/lib/mongodb",
            logPath: "/var/log/mongodb/mongod.log",
            logAppend: true,
            logRotate: "rename",
            journal: true,
            wiredTigerCacheSizeGB: 0,
            maxIncomingConnections: 65536,
            storageEngine: "wiredTiger",
            inMemorySizeGB: 0,
            redactClientLogData: false,
            setParameter: {},
        },
        auth: { enabled: false, db: "admin", username: "mdb_admin", password: "" },
        tls: {
            mode: "disabled",
            certificateKeyFile: "",
            caFile: "",
            fipsMode: false,
            generate: "manual",
            dir: "/etc/ssl/mongodb",
            days: 3650,
        },
        firewall: { enabled: false, allow: [] },
        encryption: {
            enabled: false,
            type: "keyfile",
            keyFile: "/etc/mongod-keyfile",
            kmipServerName: "",
            kmipPort: 5696,
            kmipServerCAFile: "",
            kmipClientCertificateFile: "",
            vaultServerName: "",
            vaultPort: 8200,
            vaultTokenFile: "",
            vaultSecret: "",
        },
        replicaSet: { name: "", keyFile: "", members: [], initialSyncMethod: "logical" },
        audit: { destination: "", format: "JSON", path: "", filter: "" },
        profiling: { mode: "off", slowOpThresholdMs: 100, rateLimit: 0 },
        ldap: {
            servers: "",
            transportSecurity: "none",
            queryUser: "",
            queryPassword: "",
            userToDNMapping: "",
            authzQueryTemplate: "",
        },
        kerberos: { keytab: "" },
        awsIam: { enabled: false, stsHost: "" },
        backup: {
            enabled: false,
            schedule: "weekly:sun",
            time: "03:00",
            directory: "/var/backups/mdb",
            keep: 5,
            compress: true,
            hot: false,
            host: "",
            port: 0,
            username: "",
            password: "",
            authDb: "",
            destination: [],
        },
        state: { path: "" },
        deploy: {
            hosts: [],
            user: "",
            port: 22,
            identityFile: "",
            keyFile: "",
            remoteConfig: "/etc/mdb/config.json",
            remoteCommand: "mdb install",
            parallel: false,
            bootstrap: true,
            package: "@anteros/mdb",
        },
    };
}

/** The project-local config file name — `./config.json`, found from the current directory upwards. */
export const PROJECT_CONFIG_FILE = "config.json";

/**
 * Is this `config.json` really an mdb config? `config.json` is a common name, so a file
 * found while walking up the tree is only taken when it looks like ours: a `$schema`
 * pointing at mdb.schema.json, or root keys that are all mdb config keys (an empty
 * `{}` counts — every key would take its default).
 */
export function isMdbConfigFile(file: string): boolean {
    let raw: unknown;
    try {
        const text = readFileSync(file, "utf8").replace(/^\uFEFF/, "");
        if (!text.trimStart().startsWith("{")) return false;
        raw = JSON.parse(text);
    } catch {
        return false;
    }
    if (!isPlain(raw)) return false;
    if (typeof raw.$schema === "string" && /mdb/i.test(raw.$schema)) return true;
    return Object.keys(raw)
        .filter((key) => key !== "$schema")
        .every((key) => key in CONFIG_KEYS);
}

/**
 * Walk up from `start` (the current directory by default) looking for a
 * project-local `config.json` — the same idea as a `devbox.json` next to the code.
 * A `config.json` that is not an mdb config (another tool's) is skipped.
 * Returns its absolute path, or `null` when no directory has one.
 */
export function findProjectConfig(start: string = process.cwd()): string | null {
    let dir = resolve(start);
    for (;;) {
        const candidate = join(dir, PROJECT_CONFIG_FILE);
        if (existsSync(candidate) && isMdbConfigFile(candidate)) return candidate;
        const parent = dirname(dir);
        if (parent === dir) return null;
        dir = parent;
    }
}

/** `./config.json` in the given directory (the current directory by default). */
export function projectConfigPath(dir: string = process.cwd()): string {
    return join(resolve(dir), PROJECT_CONFIG_FILE);
}

/**
 * Where the JSON config lives, first match wins:
 *
 * 1. `--config <path>`
 * 2. `MDB_CONFIG` in the environment
 * 3. a project-local `config.json` found from the current directory upwards
 * 4. the XDG path — `$XDG_CONFIG_HOME/mdb/config.json` (or `~/.config/mdb/config.json`)
 */
export function configPath(override?: string): string {
    return configPathInfo(override).path;
}

/** Where the global (XDG) config lives — `~/.config/mdb/config.json` by default. */
export function globalConfigPath(): string {
    const base = process.env.XDG_CONFIG_HOME || join(homedir(), ".config");
    return join(base, "mdb", "config.json");
}

export type ConfigPathSource = "override" | "env" | "project" | "xdg";

export type ConfigPathInfo = {
    path: string;
    /** Why this file: `--config`, `MDB_CONFIG`, a project config.json found on the way up, or the global XDG file. */
    source: ConfigPathSource;
    /** Directory the project config.json was found in (`source === "project"`). */
    projectDir?: string;
    /** The global path — and whether it exists, for the "ignored while a project file is present" hint. */
    global: string;
    globalExists: boolean;
};

/**
 * The effective config file **and why** — `mdb config path` prints the reason so a
 * `config set` that lands in a project file instead of the global one is no mystery.
 */
export function configPathInfo(override?: string): ConfigPathInfo {
    const global = globalConfigPath();
    const globalExists = existsSync(global);
    if (override && override.trim()) return { path: override.trim(), source: "override", global, globalExists };
    if (process.env.MDB_CONFIG) return { path: process.env.MDB_CONFIG, source: "env", global, globalExists };
    const project = findProjectConfig();
    if (project) return { path: project, source: "project", projectDir: dirname(project), global, globalExists };
    return { path: global, source: "xdg", global, globalExists };
}

function isPlain(value: unknown): value is Record<string, any> {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Parse a JSON (or legacy TOML) document into a full config — every missing key falls back to
 * the default. An unknown key, or a value of the wrong type, is an error.
 */
export function parseConfig(text: string): MdbConfig {
    let raw: any;
    if (configFormatOf(text) === "json") {
        try {
            raw = JSON.parse(text.replace(/^\uFEFF/, ""));
        } catch (err: any) {
            throw new MdbError(`Invalid JSON in the mdb config: ${err?.message ?? err}`, "CONFIG_INVALID");
        }
    } else {
        // a legacy config.toml — still read, the default format is JSON
        try {
            raw = TOML.parse(text);
        } catch (err: any) {
            throw new MdbError(`Invalid TOML in the mdb config: ${err?.message ?? err}`, "CONFIG_INVALID");
        }
    }
    if (!isPlain(raw)) {
        throw new MdbError("The mdb config must be a JSON object (or a TOML table)", "CONFIG_INVALID");
    }

    const config = defaultConfig();

    // the edition decides which versions are valid — it is set before `install.version` is validated
    if (isPlain(raw?.install) && raw.install.edition !== undefined) {
        setConfigValue(config, "install.edition", raw.install.edition);
    }

    for (const [section, values] of Object.entries(raw ?? {})) {
        // "$schema" is the editor hint, not a section
        if (section === "$schema") continue;
        // `psmdb` was split per capability — still read, mapped key by key below
        if (!(section in config) && section !== "psmdb") {
            throw new MdbError(`Unknown config section '${section}' — known: ${Object.keys(config).join(", ")}`, "CONFIG_UNKNOWN_KEY");
        }
        if (!isPlain(values)) {
            throw new MdbError(`Config section '${section}' must be a table ([${section}])`, "CONFIG_INVALID");
        }
        for (const [key, value] of Object.entries(values)) {
            // the `backup.destination` array — where the archives are sent (SFTP / S3), one entry per destination
            if (section === "backup" && key === "destination") {
                config.backup.destination = coerceDestinationList(config, value, "backup.destination");
                continue;
            }
            // the free `[mongod.setParameter]` table — one key per MongoDB server parameter
            if (section === "mongod" && key === "setParameter") {
                if (!isPlain(value)) {
                    throw new MdbError("`mongod.setParameter` must be a table ([mongod.setParameter])", "CONFIG_INVALID");
                }
                for (const [name, entry] of Object.entries(value)) {
                    setSetParameterEntry(config.mongod.setParameter, name, entry);
                }
                continue;
            }
            const written = `${section}.${key}`;
            // `mongod.authorization` is derived now — handled once the whole file is read
            if (written === "mongod.authorization") continue;
            const path = canonicalKey(written);
            if (!(path in CONFIG_KEYS)) {
                throw new MdbError(
                    `Unknown config key '${written}' — known: ${Object.keys(CONFIG_KEYS).join(", ")}`,
                    "CONFIG_UNKNOWN_KEY",
                );
            }
            setConfigValue(config, path as ConfigKey, value);
        }
    }

    // legacy: `mongod.authorization` was the access-control switch before it became
    // derived from `auth.enabled` — `enabled` there meant "there is an admin user"
    const legacyAuthorization = isPlain(raw?.mongod) ? (raw.mongod as any).authorization : undefined;
    if (legacyAuthorization !== undefined && !(isPlain(raw?.auth) && (raw.auth as any).enabled !== undefined)) {
        if (String(legacyAuthorization) === "enabled") config.auth.enabled = true;
    }

    return config;
}

/** Serialise the config as JSON, in the fixed key order — `$schema` first. */
export function formatConfig(config: MdbConfig): string {
    const doc = {
        $schema: SCHEMA_REF,
        install: {
            edition: config.install.edition,
            version: config.install.version,
            aptHold: config.install.aptHold,
            shell: config.install.shell,
            tools: config.install.tools,
        },
        service: { name: config.service.name, enabled: config.service.enabled, restart: config.service.restart },
        mongod: {
            port: config.mongod.port,
            bindIp: config.mongod.bindIp,
            dbPath: config.mongod.dbPath,
            logPath: config.mongod.logPath,
            logAppend: config.mongod.logAppend,
            logRotate: config.mongod.logRotate,
            journal: config.mongod.journal,
            wiredTigerCacheSizeGB: config.mongod.wiredTigerCacheSizeGB,
            maxIncomingConnections: config.mongod.maxIncomingConnections,
            storageEngine: config.mongod.storageEngine,
            inMemorySizeGB: config.mongod.inMemorySizeGB,
            redactClientLogData: config.mongod.redactClientLogData,
            ...(Object.keys(config.mongod.setParameter).length ? { setParameter: config.mongod.setParameter } : {}),
        },
        auth: { ...config.auth },
        tls: { ...config.tls },
        firewall: { enabled: config.firewall.enabled, allow: [...config.firewall.allow] },
        encryption: { ...config.encryption },
        replicaSet: {
            name: config.replicaSet.name,
            keyFile: config.replicaSet.keyFile,
            members: [...config.replicaSet.members],
            initialSyncMethod: config.replicaSet.initialSyncMethod,
        },
        audit: { ...config.audit },
        profiling: { ...config.profiling },
        ldap: { ...config.ldap },
        kerberos: { ...config.kerberos },
        awsIam: { ...config.awsIam },
        backup: { ...config.backup, destination: config.backup.destination.map((d) => ({ ...d })) },
        state: { ...config.state },
        deploy: { ...config.deploy, hosts: [...config.deploy.hosts] },
    };
    return `${JSON.stringify(doc, null, 2)}\n`;
}

/** Read the config file — a missing file means "all defaults". */
export async function readConfig(path?: string): Promise<{ path: string; exists: boolean; config: MdbConfig; text?: string }> {
    const file = configPath(path);
    const handle = Bun.file(file);
    if (await handle.exists()) {
        const text = await handle.text();
        return { path: file, exists: true, config: parseConfig(text), text };
    }
    // legacy: an older install still has a config.toml next to where config.json would be
    if (!path?.trim() && !process.env.MDB_CONFIG && file.endsWith(".json")) {
        const legacy = file.replace(/\.json$/, ".toml");
        const legacyHandle = Bun.file(legacy);
        if (await legacyHandle.exists()) {
            const text = await legacyHandle.text();
            return { path: legacy, exists: true, config: parseConfig(text), text };
        }
    }
    return { path: file, exists: false, config: defaultConfig() };
}

/** Write the config as JSON (creating the directory). */
export async function writeConfig(config: MdbConfig, path?: string): Promise<string> {
    const file = configPath(path);
    await mkdir(dirname(file), { recursive: true });
    await Bun.write(file, formatConfig(config));
    return file;
}

/** Read one dotted key (`mongod.port`). */
export function getConfigValue(config: MdbConfig, key: string): unknown {
    // an old key name still answers (`mongod.bindIp` → `mongod.bindIp`)
    const text = canonicalKey(String(key));
    if (text === "backup.destination") return config.backup.destination.map((d) => ({ ...d }));
    if (text.startsWith(DESTINATION_PREFIX)) {
        const parsed = parseDestinationPath(text);
        if (!parsed) {
            throw new MdbError(
                `Unknown config key '${key}' — use backup.destination.<index>.<field> (known fields: ${destinationKnownFields()})`,
                "CONFIG_UNKNOWN_KEY",
            );
        }
        const dest = config.backup.destination[parsed.index];
        if (!dest) return undefined;
        if (parsed.field === undefined) return { ...dest };
        if (!(parsed.field in DESTINATION_KEYS)) {
            throw new MdbError(`Unknown config key '${key}' — known: ${destinationKnownFields()}`, "CONFIG_UNKNOWN_KEY");
        }
        return (dest as unknown as Record<string, unknown>)[parsed.field];
    }
    if (text.startsWith(SETPARAMETER_PREFIX)) {
        const name = text.slice(SETPARAMETER_PREFIX.length);
        if (!SETPARAMETER_NAME_RE.test(name)) {
            throw new MdbError(`Invalid setParameter name '${name}'`, "CONFIG_INVALID");
        }
        return config.mongod.setParameter[name];
    }
    const [section, name] = text.split(".");
    if (!section || !name || !(text in CONFIG_KEYS)) {
        throw new MdbError(`Unknown config key '${key}' — known: ${Object.keys(CONFIG_KEYS).join(", ")}`, "CONFIG_UNKNOWN_KEY");
    }
    return (config as any)[section][name];
}

function coerceBoolean(key: string, raw: unknown): boolean {
    if (typeof raw === "boolean") return raw;
    const text = String(raw).trim().toLowerCase();
    if (["true", "1", "yes", "on"].includes(text)) return true;
    if (["false", "0", "no", "off"].includes(text)) return false;
    throw new MdbError(`\`${key}\` must be true or false (got '${raw}')`, "CONFIG_INVALID");
}

/**
 * Set one dotted key. The value is coerced to the key's type and validated:
 * `install.version` must be a supported MongoDB 8 version, `mongod.port` an
 * integer between 1 and 65535, an enum one of its listed values, a list a
 * JSON array or a comma-separated string.
 */
/**
 * Coerce and assign one typed value into `target[name]` — the single place the
 * key kinds (`enum:`, `port`, `host`, `path`…) are enforced. `setConfigValue`
 * calls it for the flat keys and for the `backup.destination` table alike.
 */
function applyKind(
    config: MdbConfig,
    target: Record<string, unknown>,
    name: string,
    key: string,
    kind: string,
    raw: unknown,
): void {
    if (kind === "edition") {
        const next = parseEdition(String(raw));
        // the version already in the config must still be valid for the new edition
        parseMongoVersion(config.install.version, next);
        config.install.edition = next;
        return;
    }
    if (kind === "version") {
        // only the series mdb ships — 8.0 or 8.3 (no patch, no Debian revision)
        const parsed = parseMongoVersion(String(raw), config.install.edition);
        target[name] = parsed.series;
        return;
    }
    if (kind === "boolean") {
        target[name] = coerceBoolean(key, raw);
        return;
    }
    if (kind.startsWith("enum:")) {
        const allowed = kind.slice(5).split("|");
        const value = String(raw).trim();
        if (!allowed.includes(value)) {
            throw new MdbError(`\`${key}\` must be one of ${allowed.join(", ")} (got '${raw}')`, "CONFIG_INVALID");
        }
        target[name] = value;
        return;
    }
    if (kind === "port" || kind === "portfromzero") {
        const port = Number(raw);
        const min = kind === "portfromzero" ? 0 : 1;
        if (!Number.isInteger(port) || port < min || port > 65535) {
            throw new MdbError(`\`${key}\` must be an integer between ${min} and 65535 (got '${raw}')`, "CONFIG_INVALID");
        }
        target[name] = port;
        return;
    }
    if (kind === "integer") {
        const value = Number(raw);
        if (!Number.isInteger(value) || value < 1 || value > 1_000_000) {
            throw new MdbError(`\`${key}\` must be a positive integer (got '${raw}')`, "CONFIG_INVALID");
        }
        target[name] = value;
        return;
    }
    if (kind === "number") {
        const value = Number(raw);
        if (!Number.isFinite(value) || value < 0) {
            throw new MdbError(`\`${key}\` must be a number >= 0 (got '${raw}')`, "CONFIG_INVALID");
        }
        target[name] = value;
        return;
    }
    if (kind === "cidrlist") {
        const value = Array.isArray(raw)
            ? raw.map((item) => String(item).trim()).filter(Boolean)
            : String(raw ?? "")
                  .split(",")
                  .map((item) => item.trim())
                  .filter(Boolean);
        if (kind === "cidrlist") {
            for (const item of value) {
                if (!CIDR_PATTERN.test(item)) {
                    throw new MdbError(`\`${key}\` expects IP/CIDR entries (e.g. 10.0.0.0/8) — got '${item}'`, "CONFIG_INVALID");
                }
            }
        }
        target[name] = value;
        return;
    }
    if (kind === "schedule") {
        target[name] = parseBackupSchedule(String(raw), config.backup.time).canonical;
        return;
    }
    if (kind === "time") {
        target[name] = parseBackupTime(String(raw));
        return;
    }
    if (kind === "count") {
        const value = Number(raw);
        if (!Number.isInteger(value) || value < 1 || value > 10_000) {
            throw new MdbError(`\`${key}\` must be an integer between 1 and 10000 (got '${raw}')`, "CONFIG_INVALID");
        }
        target[name] = value;
        return;
    }
    if (kind === "path" || kind === "optionalpath") {
        const value = String(raw ?? "").trim();
        if (kind === "optionalpath" && value === "") {
            target[name] = "";
            return;
        }
        if (!/^\/[A-Za-z0-9._/-]+$/.test(value) || value.includes("..")) {
            throw new MdbError(`\`${key}\` must be an absolute path of letters, digits, '.', '_', '-' and '/' (got '${raw}')`, "CONFIG_INVALID");
        }
        target[name] = value.replace(/\/+$/, "") || "/";
        return;
    }
    if (kind === "rsname") {
        const value = String(raw ?? "").trim();
        if (value !== "" && !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(value)) {
            throw new MdbError(
                `\`${key}\` must be a replica set name (letters, digits, '_' and '-', starting with a letter/digit) — got '${raw}'`,
                "CONFIG_INVALID",
            );
        }
        target[name] = value;
        return;
    }
    if (kind === "memberlist") {
        const value = Array.isArray(raw)
            ? raw.map((item) => String(item).trim()).filter(Boolean)
            : String(raw ?? "")
                  .split(",")
                  .map((item) => item.trim())
                  .filter(Boolean);
        for (const item of value) {
            const m = /^(\[[0-9a-fA-F:]+\]|[A-Za-z0-9][A-Za-z0-9._-]*):(\d{1,5})$/.exec(item);
            const port = m ? Number(m[2]) : NaN;
            if (!m || !Number.isInteger(port) || port < 1 || port > 65535) {
                throw new MdbError(
                    `\`${key}\` expects host:port entries (e.g. mongo1.example.net:27017 or [::1]:27017) — got '${item}'`,
                    "CONFIG_INVALID",
                );
            }
        }
        target[name] = value;
        return;
    }
    if (kind.startsWith("optenum:")) {
        const allowed = kind.slice(8).split("|");
        const value = String(raw ?? "").trim();
        if (value !== "" && !allowed.includes(value)) {
            throw new MdbError(`\`${key}\` must be empty or one of ${allowed.join(", ")} (got '${raw}')`, "CONFIG_INVALID");
        }
        target[name] = value;
        return;
    }
    if (kind === "json") {
        const value = String(raw ?? "").trim();
        if (value !== "") {
            try {
                JSON.parse(value);
            } catch (err: any) {
                throw new MdbError(`\`${key}\` must be valid JSON — ${err?.message ?? err}`, "CONFIG_INVALID");
            }
        }
        target[name] = value;
        return;
    }
    if (kind === "integer0") {
        const value = Number(raw);
        if (!Number.isInteger(value) || value < 0 || value > 1_000_000) {
            throw new MdbError(`\`${key}\` must be an integer between 0 and 1000000 (got '${raw}')`, "CONFIG_INVALID");
        }
        target[name] = value;
        return;
    }
    if (kind === "ratelimit") {
        const value = Number(raw);
        if (!Number.isInteger(value) || value < 0 || value > 1000) {
            throw new MdbError(`\`${key}\` must be an integer between 0 and 1000 (got '${raw}')`, "CONFIG_INVALID");
        }
        target[name] = value;
        return;
    }
    if (kind === "hostlist") {
        const value = String(raw ?? "").trim();
        if (value !== "") {
            for (const item of value.split(",").map((x) => x.trim())) {
                if (!/^[A-Za-z0-9][A-Za-z0-9._-]*(:\d{1,5})?$/.test(item)) {
                    throw new MdbError(`\`${key}\` expects host[:port] entries, comma-separated (got '${item}')`, "CONFIG_INVALID");
                }
            }
        }
        target[name] = value;
        return;
    }
    if (kind === "sshhosts") {
        const value = Array.isArray(raw)
            ? raw.map((item) => String(item).trim()).filter(Boolean)
            : String(raw ?? "")
                  .split(",")
                  .map((item) => item.trim())
                  .filter(Boolean);
        for (const item of value) {
            // [user@]host[:port] — IPv6 in brackets: [user@][2001:db8::1]:22
            const m = /^(?:([A-Za-z0-9._-]+)@)?(\[[0-9a-fA-F:]+\]|[A-Za-z0-9][A-Za-z0-9._-]*)(?::(\d{1,5}))?$/.exec(item);
            const port = m && m[3] ? Number(m[3]) : 22;
            if (!m || !Number.isInteger(port) || port < 1 || port > 65535) {
                throw new MdbError(
                    `\`${key}\` expects [user@]host[:port] entries (e.g. root@mongo1.example.net:22) — got '${item}'`,
                    "CONFIG_INVALID",
                );
            }
        }
        target[name] = value;
        return;
    }
    if (kind === "sshuser") {
        const value = String(raw ?? "").trim();
        if (value !== "" && !/^[A-Za-z0-9._-]+$/.test(value)) {
            throw new MdbError(`\`${key}\` must be an ssh user name (letters, digits, '.', '_', '-') — got '${raw}'`, "CONFIG_INVALID");
        }
        target[name] = value;
        return;
    }
    if (kind === "host") {
        const value = String(raw ?? "").trim();
        if (value && !HOST_PATTERN.test(value)) {
            throw new MdbError(
                `\`${key}\` must be a host name or IP address (letters, digits, '.', '-', ':' for IPv6) — got '${raw}'`,
                "CONFIG_INVALID",
            );
        }
        target[name] = value;
        return;
    }
    if (kind === "s3bucket") {
        const value = String(raw ?? "").trim();
        if (value !== "" && !/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(value)) {
            throw new MdbError(
                `\`${key}\` must be an S3 bucket name (lowercase letters, digits, '.', '-', 3–63 chars) — got '${raw}'`,
                "CONFIG_INVALID",
            );
        }
        target[name] = value;
        return;
    }
    if (kind === "region") {
        const value = String(raw ?? "").trim();
        if (value !== "" && !/^[a-z0-9][a-z0-9-]{0,31}$/.test(value)) {
            throw new MdbError(`\`${key}\` must be an AWS region (e.g. us-east-1) — got '${raw}'`, "CONFIG_INVALID");
        }
        target[name] = value;
        return;
    }
    if (kind === "keyprefix") {
        const value = String(raw ?? "").trim().replace(/^\/+/, "");
        if (value !== "" && !/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(value)) {
            throw new MdbError(
                `\`${key}\` must be an object key prefix (letters, digits, '.', '_', '-', '/') — got '${raw}'`,
                "CONFIG_INVALID",
            );
        }
        target[name] = value;
        return;
    }
    if (kind === "deploypackage") {
        const value = String(raw ?? "").trim();
        if (/\.tgz$/i.test(value)) {
            // a local tarball (bun pm pack) — letters, digits, '.', '_', '-', '/', no '..'
            if (!/^[A-Za-z0-9._/-]+\.tgz$/i.test(value) || value.includes("..")) {
                throw new MdbError(
                    `\`${key}\` must be an npm package name or a .tgz path (letters, digits, '.', '_', '-', '/') (got '${raw}')`,
                    "CONFIG_INVALID",
                );
            }
            target[name] = value;
            return;
        }
        if (!/^(@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*(@[A-Za-z0-9][A-Za-z0-9._^~-]*)?$/.test(value)) {
            throw new MdbError(
                `\`${key}\` must be an npm package name — \`@scope/name\`, optionally pinned with @version — or a .tgz path (got '${raw}')`,
                "CONFIG_INVALID",
            );
        }
        target[name] = value;
        return;
    }
    if (kind === "optionalurl") {
        const value = String(raw ?? "").trim().replace(/\/+$/, "");
        if (value !== "" && !/^https?:\/\/[A-Za-z0-9][A-Za-z0-9._-]*(:[0-9]{1,5})?(\/[A-Za-z0-9._/-]*)?$/.test(value)) {
            throw new MdbError(`\`${key}\` must be an http(s) URL (e.g. http://127.0.0.1:9000) — got '${raw}'`, "CONFIG_INVALID");
        }
        target[name] = value;
        return;
    }
    if (typeof raw !== "string") {
        throw new MdbError(`\`${key}\` must be a string`, "CONFIG_INVALID");
    }
    target[name] = raw;
    return;
}

export function setConfigValue(config: MdbConfig, key: ConfigKey | string, raw: unknown): MdbConfig {
    // an old key name is accepted and lands on the current one (`mongod.bindIp` → `mongod.bindIp`)
    const path = canonicalKey(String(key));
    if (path.startsWith(SETPARAMETER_PREFIX)) {
        setSetParameterEntry(config.mongod.setParameter, path.slice(SETPARAMETER_PREFIX.length), coerceSetParameterCli(raw));
        return config;
    }
    if (path === "backup.destination") {
        config.backup.destination = coerceDestinationList(config, raw, path);
        return config;
    }
    if (path.startsWith(DESTINATION_PREFIX)) {
        const parsed = parseDestinationPath(path);
        if (!parsed) {
            throw new MdbError(
                `Unknown config key '${key}' — use backup.destination.<index>.<field> (known fields: ${destinationKnownFields()})`,
                "CONFIG_UNKNOWN_KEY",
            );
        }
        const list = config.backup.destination;
        if (parsed.index > list.length) {
            throw new MdbError(
                `backup.destination index ${parsed.index} skips index ${list.length} — destinations are added in order: 0, 1, 2…`,
                "CONFIG_INVALID",
            );
        }
        if (parsed.field === undefined) {
            list[parsed.index] = coerceDestination(config, raw, `backup.destination.${parsed.index}`);
            return config;
        }
        const kinds = DESTINATION_KEYS as Record<string, string>;
        if (!(parsed.field in kinds)) {
            throw new MdbError(`Unknown config key '${key}' — known: ${destinationKnownFields()}`, "CONFIG_UNKNOWN_KEY");
        }
        if (parsed.index === list.length) list.push(defaultDestination());
        applyKind(config, list[parsed.index] as unknown as Record<string, unknown>, parsed.field, path, kinds[parsed.field]!, raw);
        return config;
    }
    if (!(path in CONFIG_KEYS)) {
        throw new MdbError(`Unknown config key '${key}' — known: ${Object.keys(CONFIG_KEYS).join(", ")}`, "CONFIG_UNKNOWN_KEY");
    }
    const [section, name] = path.split(".") as [keyof MdbConfig, string];
    applyKind(config, config[section] as Record<string, unknown>, name, path, CONFIG_KEYS[path as ConfigKey], raw);
    return config;
}
