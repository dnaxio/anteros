import { mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
    CONFIG_KEYS,
    DESTINATION_KEYS,
    DESTINATION_TYPES,
    defaultDestination,
    SCHEMA_DRAFT,
    SCHEMA_FILE,
    SCHEMA_ID,
    defaultConfig,
    type ConfigKey,
    type MdbConfig,
} from "./config";

/**
 * The **JSON Schema** of the mdb config — derived from `CONFIG_KEYS` and
 * `defaultConfig()`, never written by hand.
 *
 * The config carries `"$schema": "./mdb.schema.json"`; `mdb config init` and
 * `mdb config set` write the schema file next to the config. VS Code (and any
 * editor with a JSON language service) then offers completion + validation for
 * every key without installing anything.
 *
 * What the schema cannot express — the cross-field rules (`TLS_CERT_REQUIRED`,
 * `REPLICA_KEY_REQUIRED`, `PSMDB_EDITION`, `SETPARAMETER_CONFLICT`…) — stays in
 * the code and is enforced by `mdb` itself.
 */

/** JSON Schema (draft 2020-12) pattern for a value, per key — mirrors the checks in `setConfigValue`/`setParameter`. */
const PATTERNS = {
    /** absolute path, no `..` */
    path: "^/(?!.*\\.\\.)[A-Za-z0-9._/-]+$",
    /** absolute path, or "" */
    optionalPath: "^(|/(?!.*\\.\\.)[A-Za-z0-9._/-]+)$",
    /** `host:port` — hostname, IPv4, bracketed IPv6 */
    member: "^(\\[[0-9a-fA-F:]+\\]|[A-Za-z0-9][A-Za-z0-9._-]*):([1-9][0-9]{0,4})$",
    /** CIDR or plain IP */
    cidr: "^(\\d{1,3}(\\.\\d{1,3}){3}|[0-9a-fA-F:]+)(/\\d{1,3})?$",
    /** hostname, IPv4/IPv6, optional :port — "" allowed (the key has a local fallback) */
    host: "^$|^[A-Za-z0-9][A-Za-z0-9._-]*(:[0-9]{1,5})?$|^[0-9a-fA-F:]+$",
    /** `host[:port]` list entry (inside ldapServers) — "" allowed (LDAP off) */
    hostPort: "^$|^[A-Za-z0-9][A-Za-z0-9._-]*(:[0-9]{1,5})?$",
    /** `[user@]host[:port]` */
    sshHost: "^(?:([A-Za-z0-9._-]+)@)?(\\[[0-9a-fA-F:]+\\]|[A-Za-z0-9][A-Za-z0-9._-]*)(?::(\\d{1,5}))?$",
    sshUser: "^(|[A-Za-z0-9._-]+)$",
    replicaName: "^(|[A-Za-z0-9][A-Za-z0-9_-]{0,63})$",
    time: "^([01]?\\d|2[0-3]):[0-5]\\d$",
    /** `daily`, `weekly:<day>`, `monthly:first|last`, or a bare weekday */
    schedule:
        "^(daily|weekly:(sun|mon|tue|wed|thu|fri|sat)(day|sday|sday|nesday|rsday|day|urday)?|monthly:(first|last)|(sun|mon|tue|wed|thu|fri|sat)(day|sday|sday|nesday|rsday|day|urday)?)$",
    /** AWS region (`us-east-1`) — "" allowed */
    region: "^$|^[a-z0-9][a-z0-9-]{0,31}$",
    /** S3 object key prefix — "" allowed, no leading slash */
    keyPrefix: "^(|[A-Za-z0-9][A-Za-z0-9._/-]*)$",
    /** http(s) URL or "" */
    optionalUrl: "^(|https?://[A-Za-z0-9][A-Za-z0-9._-]*(:[0-9]{1,5})?(/[A-Za-z0-9._/-]*)?)$",
    /** npm package name, optional `@version` — `@anteros/mdb`, `@anteros/mdb@0.0.1` — or a local `.tgz` tarball */
    deployPackage:
        "^((@[a-z0-9][a-z0-9._-]*/)?[a-z0-9][a-z0-9._-]*(@[A-Za-z0-9][A-Za-z0-9._^~-]*)?|[A-Za-z0-9._/-]+\\.tgz)$",
    /** 8, 8.0, 8.0.12 — Percona also 8.3 and 8.0.40-17.bullseye */
    version: "^[vV]?\\d+(\\.\\d+){0,2}(-[0-9a-z.+~]+)?$",
} as const;

/** Short description of every key — shown as a hover in the editor. */
export const CONFIG_DESCRIPTIONS: Record<ConfigKey, string> = {
    "install.edition": "MongoDB build: `mongodb` (MongoDB Community Edition) or `percona` (Percona Server for MongoDB).",
    "install.version": "MongoDB series mdb installs: `8.0` or `8.3` (both editions — `8` is an alias of 8.0). mdb controls the supported versions.",
    "install.aptHold": "Hold the MongoDB packages after install (apt-mark hold).",
    "install.shell": "Install mongosh.",
    "install.tools": "Install the database tools (mongodump, mongorestore, …).",
    "service.name": "systemd unit name of mongod.",
    "service.enabled": "Enable the unit at boot (systemctl enable).",
    "service.restart": "systemd Restart= policy: no | on-failure | always.",
    "mongod.port": "MongoDB port.",
    "mongod.bindIp": "Address(es) mongod listens on — comma-separated.",
    "mongod.dbPath": "Data directory.",
    "mongod.logPath": "Log file path.",
    "mongod.logAppend": "Append to the log file instead of rotating on start.",
    "mongod.logRotate": "Log rotation: `rename` (MongoDB renames the file to a timestamped one) or `reopen` (for an external logrotate — needs logAppend = true).",
    "mongod.journal": "Enable the journal (storage.journal.enabled).",
    "mongod.wiredTigerCacheSizeGB": "WiredTiger cache in GB — 0 = MongoDB default (half the RAM − 1 GB).",
    "mongod.maxIncomingConnections": "net.maxIncomingConnections.",
    "auth.enabled": "Authentication: create the admin user on install and turn `security.authorization` on (a replica set always runs with it).",
    "auth.db": "Authentication database of the admin user — must be `admin` for a replica set.",
    "auth.username": "Admin user name.",
    "auth.password": "Admin password — empty reads MDB_ADMIN_PASSWORD (or `mdb secret set auth.password`).",
    "tls.mode": "TLS mode: disabled | allowTLS | preferTLS | requireTLS.",
    "tls.certificateKeyFile": "PEM file with the server certificate and private key.",
    "tls.caFile": "CA file used to verify client certificates.",
    "tls.fipsMode": "FIPS 140-2 mode (Percona): net.tls.FIPSMode — needs TLS enabled and the OpenSSL FIPS module.",
    "tls.generate": "`manual` (default): you provide the certificate files — `auto`: `mdb install` generates the CA and the server certificate (mdb tls generate).",
    "tls.dir": "Directory of the generated certificates (tls.generate = auto) — default /etc/ssl/mongodb.",
    "tls.days": "Validity of the generated certificates in days (default 3650).",
    "firewall.enabled": "Open the mongod port in ufw for the allowed CIDRs.",
    "firewall.allow": "CIDR allow-list for ufw, e.g. [\"10.0.0.0/8\"].",
    "encryption.enabled": "Data-at-rest encryption (Percona Server for MongoDB only).",
    "encryption.type": "Key manager: keyfile | kmip | vault.",
    "encryption.keyFile": "Local keyfile path (encryption.type = keyfile).",
    "encryption.kmipServerName": "KMIP server host.",
    "encryption.kmipPort": "KMIP server port.",
    "encryption.kmipServerCAFile": "CA certificate of the KMIP server.",
    "encryption.kmipClientCertificateFile": "KMIP client certificate (PEM with key).",
    "encryption.vaultServerName": "HashiCorp Vault host.",
    "encryption.vaultPort": "Vault port.",
    "encryption.vaultTokenFile": "File holding the Vault token.",
    "encryption.vaultSecret": "Vault secret path (KV v2), e.g. secret/data/mongodb.",
    "replicaSet.name": "Replica set name — empty = standalone.",
    "replicaSet.keyFile": "Shared keyfile path (openssl rand -base64 756).",
    "replicaSet.members": "Replica set members as host:port — empty = this host alone.",
    "backup.enabled": "Run archive backups on a systemd timer.",
    "backup.schedule": "When: daily | weekly:<day> | monthly:first | monthly:last.",
    "backup.time": "Time of day for the schedule (HH:MM).",
    "backup.directory": "Directory holding the archives.",
    "backup.keep": "How many archives are kept (newest first).",
    "backup.compress": "Compress the archive (mongodump --gzip).",
    "backup.hot": "Percona hot backup (createBackup) instead of mongodump — Percona only.",
    "backup.host": "Target server for backup/restore — empty = this host.",
    "backup.port": "Target port — 0 = mongod.port.",
    "backup.username": "Dedicated backup user (roles backup + restore) — empty = auth.username.",
    "backup.password": "Backup user password — empty reads MDB_BACKUP_PASSWORD (or the OS secret store).",
    "backup.authDb": "Authentication database of the backup user — empty = auth.db.",
    "state.path": "DuckDB journal path — empty = $XDG_STATE_HOME/mdb/mdb.duckdb.",
    "mongod.storageEngine": "Storage engine: wiredTiger (default) | inMemory (Percona Memory Engine).",
    "replicaSet.initialSyncMethod": "Initial sync of a new replica set member: logical (default) | fileCopyBased (FCBIS, Percona).",
    "mongod.inMemorySizeGB": "Size of the in-memory engine (GB) — 0 = default.",
    "mongod.redactClientLogData": "Redact sensitive values in the log.",
    "audit.destination": "Audit log destination (Percona): \"\" (off) | console | file | syslog.",
    "audit.format": "Audit log format: JSON | BSON (file destination only).",
    "audit.path": "Audit log file path (audit.destination = file).",
    "audit.filter": "Audit filter as a JSON string, e.g. '{\"users.user\":\"tim\"}' (JSON format only).",
    "profiling.mode": "Slow-query profiler mode (Percona): off | slowOp | all.",
    "profiling.slowOpThresholdMs": "Slow query threshold (ms).",
    "profiling.rateLimit": "Sample fast queries — 0 = off, 1..1000 (needs profiling.mode = all).",
    "ldap.servers": "LDAP servers (host[:port], comma-separated) (Percona) — enables PLAIN LDAP auth.",
    "ldap.transportSecurity": "LDAP transport: none | tls.",
    "ldap.queryUser": "LDAP query user DN.",
    "ldap.queryPassword": "LDAP query user password.",
    "ldap.userToDNMapping": "JSON array of {match, substitution} mappings.",
    "ldap.authzQueryTemplate": "LDAP authorization query template — enables LDAP authorization.",
    "kerberos.keytab": "Kerberos keytab path (KRB5_KTNAME) (Percona) — enables GSSAPI.",
    "awsIam.enabled": "Enable MONGODB-AWS authentication (Percona).",
    "awsIam.stsHost": "Custom AWS STS endpoint.",
    "deploy.hosts": "Servers to deploy to: [user@]host[:port].",
    "deploy.user": "Default ssh user when a host has none.",
    "deploy.port": "Default ssh port.",
    "deploy.identityFile": "ssh private key (-i).",
    "deploy.keyFile": "Local keyfile pushed to the hosts (replica set).",
    "deploy.remoteConfig": "Where the config lands on each server.",
    "deploy.remoteCommand": "Command run on each server (prefixed with sudo).",
    "deploy.parallel": "Run the hosts concurrently.",
    "deploy.bootstrap": "Install bun + the mdb package on a host where `mdb` is missing, before touching it (default true).",
    "deploy.package":
        "The package installed on a host during the bootstrap — `@anteros/mdb`, pinned (`@anteros/mdb@0.0.1`), or a local `.tgz` tarball scp'd to the host (when the package is not on npm yet).",
};

/** Descriptions of the `backup.destination` fields — shown as a hover in the editor. */
export const DESTINATION_DESCRIPTIONS: Record<keyof typeof DESTINATION_KEYS, string> = {
    type: `Destination kind: ${DESTINATION_TYPES.map((t) => `\`${t}\``).join(" | ")} (S3-compatible object storage included).`,
    host: "SFTP server host name or IP address.",
    port: "SFTP port (default 22).",
    user: "SFTP user name.",
    identityFile: "SFTP: ssh private key (`-i`). Empty = ssh-agent / default key / password.",
    password: "SFTP password (sshpass -e). Empty → `MDB_DESTINATION_PASSWORD` (env or `/etc/mdb/backup.env`).",
    directory: "SFTP: absolute directory on the server where the archives are written.",
    bucket: "S3: bucket name.",
    region: "S3: region of the signing (SigV4) — default `us-east-1`.",
    endpoint: "S3: custom endpoint URL for an S3-compatible service (MinIO, Ceph, R2, Wasabi…). Empty = AWS.",
    accessKeyId: "S3: access key id.",
    secretAccessKey: "S3: secret access key. Empty → `MDB_S3_SECRET_ACCESS_KEY` (env or `/etc/mdb/backup.env`).",
    prefix: "S3: key prefix of the archives (default `mdb/`).",
    forcePathStyle: "S3: path-style addressing (`endpoint/bucket/key`) — MinIO, Ceph; custom endpoints already use it.",
};

export type JsonSchema = Record<string, any>;

/** The JSON Schema fragment of one kind (see `CONFIG_KEYS`). */
function schemaForKind(kind: string): JsonSchema {
    if (kind.startsWith("enum:")) {
        return { type: "string", enum: kind.slice(5).split("|") };
    }
    if (kind.startsWith("optenum:")) {
        return { type: "string", enum: [...kind.slice(8).split("|"), ""] };
    }
    switch (kind) {
        case "boolean":
            return { type: "boolean" };
        case "string":
        case "json":
            return { type: "string" };
        case "edition":
            return { type: "string", enum: ["mongodb", "percona"] };
        case "version":
            return { type: "string", pattern: PATTERNS.version };
        case "port":
            return { type: "integer", minimum: 1, maximum: 65535 };
        case "portfromzero":
            return { type: "integer", minimum: 0, maximum: 65535 };
        case "integer":
            return { type: "integer", minimum: 1, maximum: 1_000_000 };
        case "integer0":
            return { type: "integer", minimum: 0, maximum: 1_000_000 };
        case "number":
            return { type: "number", minimum: 0 };
        case "count":
            return { type: "integer", minimum: 1, maximum: 10_000 };
        case "ratelimit":
            return { type: "integer", minimum: 0, maximum: 1000 };
        case "path":
            return { type: "string", pattern: PATTERNS.path };
        case "optionalpath":
            return { type: "string", pattern: PATTERNS.optionalPath };
        case "host":
            return { type: "string", pattern: PATTERNS.host };
        case "hostlist": {
            const one = "[A-Za-z0-9][A-Za-z0-9._-]*(:[0-9]{1,5})?";
            return { type: "string", pattern: `^$|^${one}(,${one})*$` };
        }
        case "sshuser":
            return { type: "string", pattern: PATTERNS.sshUser };
        case "rsname":
            return { type: "string", pattern: PATTERNS.replicaName };
        case "time":
            return { type: "string", pattern: PATTERNS.time };
        case "schedule":
            return { type: "string", pattern: PATTERNS.schedule };
        case "cidrlist":
            return { type: "array", items: { type: "string", pattern: PATTERNS.cidr } };
        case "memberlist":
            return { type: "array", items: { type: "string", pattern: PATTERNS.member } };
        case "sshhosts":
            return { type: "array", items: { type: "string", pattern: PATTERNS.sshHost } };
        case "deploypackage":
            return { type: "string", pattern: PATTERNS.deployPackage };
        case "s3bucket":
            return { type: "string", pattern: "^(|[a-z0-9][a-z0-9.-]{1,61}[a-z0-9])$" };
        case "region":
            return { type: "string", pattern: PATTERNS.region };
        case "keyprefix":
            return { type: "string", pattern: PATTERNS.keyPrefix };
        case "optionalurl":
            return { type: "string", pattern: PATTERNS.optionalUrl };
        default:
            return {};
    }
}

/** `{a: {b: 1}}` + `"a.b"` → `1` */
function valueAt(config: MdbConfig, path: string): unknown {
    const [section, name] = path.split(".") as [keyof MdbConfig, string];
    return (config[section] as any)?.[name];
}

/**
 * The JSON Schema of the mdb config (draft 2020-12) — one property per
 * section, one nested property per key, with type, bounds, enum/pattern,
 * default and description. Unknown sections/keys are refused
 * (`additionalProperties: false`), like `parseConfig` does.
 */
export function configSchema(): JsonSchema {
    const defaults = defaultConfig();
    const sections: Record<string, JsonSchema> = {};

    for (const key of Object.keys(CONFIG_KEYS) as ConfigKey[]) {
        const [section, name] = key.split(".") as [string, string];
        sections[section] ??= {
            type: "object",
            additionalProperties: false,
            properties: {},
        };
        const property: JsonSchema = {
            ...schemaForKind(CONFIG_KEYS[key]),
            default: valueAt(defaults, key),
            description: CONFIG_DESCRIPTIONS[key],
        };
        if (property.description === undefined) delete property.description;
        sections[section]!.properties[name] = property;
    }

    // `backup.destination` — an ARRAY of destinations (SFTP / S3), one object per field set
    const destinationDefaults = defaultDestination() as unknown as Record<string, unknown>;
    sections.backup!.properties.destination = {
        type: "array",
        description:
            "Destinations the backup archive is sent to after a successful dump — SFTP or S3; every entry receives the archive (an empty array = local only).",
        default: [],
        items: {
            type: "object",
            additionalProperties: false,
            properties: Object.fromEntries(
                (Object.keys(DESTINATION_KEYS) as (keyof typeof DESTINATION_KEYS)[]).map((field) => [
                    field,
                    {
                        ...schemaForKind(DESTINATION_KEYS[field]),
                        default: destinationDefaults[field],
                        description: DESTINATION_DESCRIPTIONS[field],
                    },
                ]),
            ),
        },
    };

    // the free table: one key per MongoDB server parameter
    sections.mongod!.properties.setParameter = {
        type: "object",
        description:
            "Free table — one key per MongoDB server parameter, written to setParameter of mongod.conf (e.g. \"storage.oplogSizeMB\": 10240).",
        additionalProperties: { type: ["boolean", "number", "string", "object"] },
    };

    return {
        $schema: SCHEMA_DRAFT,
        $id: SCHEMA_ID,
        title: "mdb configuration",
        description: "Configuration of the mdb CLI — MongoDB / Percona Server for MongoDB on Debian and Ubuntu.",
        type: "object",
        additionalProperties: false,
        properties: {
            $schema: {
                type: "string",
                description: "Path or URL of this JSON Schema.",
            },
            ...sections,
        },
    };
}

/**
 * Write `mdb.schema.json` next to the given config file (its directory).
 * Returns the schema file path.
 */
export async function writeSchema(nextToConfig: string): Promise<string> {
    const dir = dirname(nextToConfig);
    const file = join(dir, SCHEMA_FILE);
    await mkdir(dir, { recursive: true });
    await Bun.write(file, `${JSON.stringify(configSchema(), null, 2)}\n`);
    return file;
}
