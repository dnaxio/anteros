import { dirname } from "node:path";
import { MdbError } from "./errors";
import type { MdbConfig } from "./config";
import { tlsCaFile, tlsCertFile } from "./tls";
import { assertPsmdbEdition, psmdbDoc } from "./psmdb";

/**
 * `/etc/mongod.conf` — the server configuration, rendered from the `mdb` JSON
 * config. MongoDB's config file is YAML; rendered with Bun's built-in
 * `Bun.YAML.stringify`.
 */

const YAML = (Bun as any).YAML as { stringify(value: unknown, replacer?: unknown, space?: number): string };

export const MONGOD_CONF_PATH = "/etc/mongod.conf";

/**
 * The `mongod.conf` document for a config.
 *
 * `security.authorization` is **derived**, never configured: `auth.enabled` (or a
 * replica set — `security.keyFile` implies it) turns it on. The bootstrap of an
 * auth-enabled install needs to override it for the first pass: write
 * `disabled`, create the admin user, then write `enabled` — `options.authorization`.
 *
 * TLS: a `tls.mode` other than `disabled` requires `tls.certificateKeyFile`.
 */
export function mongodConf(config: MdbConfig, options: { authorization?: "disabled" | "enabled" } = {}): string {
    const { mongod, tls } = config;
    // one switch: `auth.enabled` (what mdb manages) — `security.keyFile` of a replica set implies it
    const authorization = options.authorization ?? (config.replicaSet.name || config.auth.enabled ? "enabled" : "disabled");

    if (mongod.logRotate === "reopen" && !mongod.logAppend) {
        throw new MdbError(
            "mongod.logRotate is 'reopen' but mongod.logAppend is false — reopening the log file needs logAppend: true " +
                "(otherwise mongod truncates it on start)",
            "LOG_ROTATE_APPEND_REQUIRED",
        );
    }

    if (tls.generate === "auto" && tls.mode === "disabled") {
        throw new MdbError(
            "tls.generate is 'auto' but tls.mode is 'disabled' — generated certificates need TLS on: set tls.mode (requireTLS)",
            "TLS_MODE_REQUIRED",
        );
    }

    // `tls.generate = auto` → the certificates live in tls.dir (server.pem / ca.crt) unless explicit paths are given
    if (tls.mode !== "disabled" && tls.generate !== "auto" && !tls.certificateKeyFile) {
        throw new MdbError(
            `tls.mode is '${tls.mode}' but tls.certificateKeyFile is empty — a TLS server needs a certificate ` +
                "(set tls.generate = \"auto\" to have mdb generate it, or mdb tls generate)",
            "TLS_CERT_REQUIRED",
        );
    }
    const certificateKeyFile = tls.generate === "auto" ? tlsCertFile(config) : tls.certificateKeyFile;
    const caFile = tls.generate === "auto" ? tlsCaFile(config) : tls.caFile;

    // FIPS mode (Percona): the OpenSSL FIPS module is used for TLS — it needs TLS on, and PSMDB
    if (tls.fipsMode) {
        if (config.install.edition !== "percona") {
            throw new MdbError(
                "tls.fipsMode requires Percona Server for MongoDB — MongoDB Community Edition has no FIPS mode (set install.edition = \"percona\")",
                "PSMDB_EDITION",
            );
        }
        if (tls.mode === "disabled") {
            throw new MdbError(
                "tls.fipsMode is true but tls.mode is 'disabled' — FIPS runs inside TLS: set tls.mode (requireTLS) and tls.certificateKeyFile",
                "FIPS_TLS_REQUIRED",
            );
        }
    }

    const doc: Record<string, any> = {
        systemLog: {
            destination: "file",
            path: mongod.logPath,
            logAppend: mongod.logAppend,
            // `rename` is MongoDB's own default — only `reopen` changes the file
            ...(mongod.logRotate !== "rename" ? { logRotate: mongod.logRotate } : {}),
        },
        storage: {
            dbPath: mongod.dbPath,
            journal: { enabled: mongod.journal },
            ...(mongod.wiredTigerCacheSizeGB > 0
                ? { wiredTiger: { engineConfig: { cacheSizeGB: mongod.wiredTigerCacheSizeGB } } }
                : {}),
        },
        net: {
            port: mongod.port,
            bindIp: mongod.bindIp,
            maxIncomingConnections: mongod.maxIncomingConnections,
            ...(tls.mode !== "disabled"
                ? {
                      tls: {
                          mode: tls.mode,
                          certificateKeyFile,
                          ...(caFile ? { CAFile: caFile } : {}),
                          ...(tls.fipsMode ? { FIPSMode: true } : {}),
                      },
                  }
                : {}),
        },
        security: {
            authorization,
            ...(config.replicaSet.name ? { keyFile: config.replicaSet.keyFile } : {}),
            ...encryptionBlock(config),
        },
    };

    if (config.replicaSet.name) {
        if (!config.replicaSet.keyFile) {
            throw new MdbError("replicaSet.name is set but replicaSet.keyFile is empty", "REPLICA_KEY_REQUIRED");
        }
        doc.replication = { replSetName: config.replicaSet.name };
    }

    // Percona Server for MongoDB features — audit, profiling, ldap, kerberos, awsIam, in-memory engine
    assertPsmdbEdition(config);
    const percona = psmdbDoc(config);
    if (percona.storage) Object.assign(doc.storage, percona.storage);
    if (percona.security) Object.assign(doc.security, percona.security);
    if (percona.auditLog) doc.auditLog = percona.auditLog;
    if (percona.operationProfiling) doc.operationProfiling = percona.operationProfiling;
    if (percona.setParameter) doc.setParameter = percona.setParameter;

    // [mongod.setParameter] — the free table, merged on top of what the auth features already wrote
    const custom = config.mongod.setParameter ?? {};
    if (Object.keys(custom).length) {
        const merged: Record<string, any> = { ...(doc.setParameter ?? {}) };
        for (const [name, value] of Object.entries(custom)) {
            if (name in merged) {
                throw new MdbError(
                    `setParameter '${name}' is already set by an auth feature (ldap / kerberos / awsIam / fileCopyBased) — remove it from [mongod.setParameter] or turn the feature off`,
                    "SETPARAMETER_CONFLICT",
                );
            }
            merged[name] = value;
        }
        doc.setParameter = merged;
    }

    // mongod.conf starts with the storage/security layout MongoDB documents
    return `# Generated by mdb — changes will be overwritten on install\n${YAML.stringify(doc, null, 2)}`;
}

/**
 * The `security.enableEncryption` block — **data-at-rest encryption**, a
 * Percona Server for MongoDB feature (MongoDB Community Edition does not
 * include it):
 *
 * - `keyfile` — `security.enableEncryption: true` + `security.encryptionKeyFile`
 *   (a base64 key, `openssl rand -base64 32`),
 * - `kmip` — `security.kmip { serverName, port, serverCAFile, clientCertificateFile }`,
 * - `vault` — `security.vault { serverName, port, tokenFile, secret }` (KV v2).
 *
 * https://docs.percona.com/percona-server-for-mongodb/8.0/data-at-rest-encryption.html
 */
export function encryptionBlock(config: MdbConfig): Record<string, any> {
    const { encryption } = config;
    if (!encryption.enabled) return {};

    if (config.install.edition !== "percona") {
        throw new MdbError(
            "encryption.enabled requires Percona Server for MongoDB — MongoDB Community Edition has no data-at-rest encryption (set install.edition = \"percona\")",
            "ENCRYPTION_EDITION",
        );
    }

    if (encryption.type === "keyfile") {
        if (!encryption.keyFile) {
            throw new MdbError("encryption.type is 'keyfile' but encryption.keyFile is empty", "ENCRYPTION_KEYFILE_REQUIRED");
        }
        return { enableEncryption: true, encryptionKeyFile: encryption.keyFile };
    }

    if (encryption.type === "kmip") {
        if (!encryption.kmipServerName || !encryption.kmipClientCertificateFile) {
            throw new MdbError(
                "encryption.type is 'kmip' but kmipServerName / kmipClientCertificateFile is empty",
                "ENCRYPTION_KMIP_REQUIRED",
            );
        }
        return {
            enableEncryption: true,
            kmip: {
                serverName: encryption.kmipServerName,
                port: encryption.kmipPort,
                ...(encryption.kmipServerCAFile ? { serverCAFile: encryption.kmipServerCAFile } : {}),
                clientCertificateFile: encryption.kmipClientCertificateFile,
            },
        };
    }

    if (!encryption.vaultServerName || !encryption.vaultTokenFile || !encryption.vaultSecret) {
        throw new MdbError(
            "encryption.type is 'vault' but vaultServerName / vaultTokenFile / vaultSecret is empty",
            "ENCRYPTION_VAULT_REQUIRED",
        );
    }
    return {
        enableEncryption: true,
        vault: {
            serverName: encryption.vaultServerName,
            port: encryption.vaultPort,
            tokenFile: encryption.vaultTokenFile,
            secret: encryption.vaultSecret,
        },
    };
}

/**
 * The shell command that creates the local encryption key file (`openssl rand
 * -base64 32`, 0600, owned by mongodb) — **only when it is absent**: regenerating
 * the key would make the encrypted data unreadable. Same `test -s … ||` guard as
 * the replica set keyfile, and the directory is only created when missing (it is
 * often `/etc`, whose permissions must not be touched).
 */
export function encryptionKeyCommand(config: MdbConfig): string {
    const file = config.encryption.keyFile;
    const dir = dirname(file);
    const create = `test -s ${file} || openssl rand -base64 32 > ${file}`;
    return [
        `sudo sh -c 'test -d ${dir} || install -d -o mongodb -g mongodb -m 700 ${dir}'`,
        `sudo sh -c '${create}'`,
        `sudo chmod 600 ${file}`,
        `sudo chown mongodb:mongodb ${file}`,
    ].join(" && ");
}

/** Quote a value for a single-quoted shell argument: `it's` → `'it'\''s'`. */
export function shellQuote(value: string): string {
    return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

/**
 * The `mongosh` command that creates the admin user (`root` on `auth.db`) —
 * run once, right after the first start with `authorization: disabled`.
 * The password comes from `auth.password`, or from the `MDB_ADMIN_PASSWORD`
 * environment variable when the config leaves it empty.
 */
/**
 * A replica set replicates the users to every member: on members 2 and 3 the
 * `createUser` is already done (user exists), the localhost exception is closed
 * (unauthorized) and the node is not primary. Those outcomes mean "already
 * handled elsewhere" — wrap the script so the install does not stop there.
 */
export function tolerateExistingUser(script: string): string {
    return (
        `try { ${script} } catch (e) { ` +
        `if (![51003, 11000, 13, 10107, 13435].includes(e.code) && !/already exists/i.test(String(e.message))) throw e }`
    );
}

export function createAdminUserCommand(config: MdbConfig): string {
    const { auth } = config;
    // Empty password in the config → `MDB_ADMIN_PASSWORD` is read at run time
    // (never the password in the command line / shell history when it can be avoided).
    const password = auth.password
        ? JSON.stringify(auth.password)
        : "process.env.MDB_ADMIN_PASSWORD";
    const create =
        `db.getSiblingDB(${JSON.stringify(auth.db)})` +
        `.createUser({user: ${JSON.stringify(auth.username)}, pwd: ${password}, ` +
        `roles: [{role: "root", db: "admin"}]})`;
    // a replica set replicates the user: on the other members the createUser is already done
    const script = config.replicaSet.name ? tolerateExistingUser(create) : create;
    return `mongosh --quiet --host 127.0.0.1 --port ${config.mongod.port} --eval ${shellQuote(script)}`;
}
