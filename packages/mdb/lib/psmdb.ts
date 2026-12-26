import { dirname } from "node:path";
import { MdbError } from "./errors";
import { shellQuote } from "./mongodConf";
import type { MdbConfig } from "./config";
import type { PlanStep } from "./install";

/**
 * **Percona Server for MongoDB** features — everything the comparison table
 * (https://docs.percona.com/percona-server-for-mongodb/8.0/comparison.html)
 * gives PSMDB over MongoDB Community Edition. Each capability has its own
 * section in the config (the old `[psmdb]` section was split):
 *
 *   mongod.storageEngine = "inMemory"   Percona Memory Engine   (storage.engine)
 *   mongod.redactClientLogData = true   log redaction           (security.redactClientLogData)
 *   audit.destination = "file"          auditing                (auditLog)
 *   profiling.mode = "all"              profiler + rate limit   (operationProfiling + rateLimit)
 *   ldap.servers = …                    LDAP auth + authz       (security.ldap, setParameter PLAIN)
 *   kerberos.keytab = …                 Kerberos (GSSAPI)       (KRB5_KTNAME, setParameter GSSAPI)
 *   awsIam.enabled = true               AWS IAM (MONGODB-AWS)   (setParameter)
 *   replicaSet.initialSyncMethod        FCBIS                   (setParameter)
 *
 * Encryption at rest already lives in `[encryption]`; hot backup in `[backup] hot`.
 * All of it is PSMDB-only — enabling any of these on the `mongodb` edition is `PSMDB_EDITION`.
 */

const auditLogOn = (c: MdbConfig) => c.audit.destination !== "";
const ldapOn = (c: MdbConfig) => c.ldap.servers !== "";
const kerberosOn = (c: MdbConfig) => c.kerberos.keytab !== "";
const awsIamOn = (c: MdbConfig) => c.awsIam.enabled;
const inMemoryOn = (c: MdbConfig) => c.mongod.storageEngine === "inMemory";
const fcBisOn = (c: MdbConfig) => c.replicaSet.initialSyncMethod === "fileCopyBased";
const profilingOn = (c: MdbConfig) => c.profiling.mode !== "off" || c.profiling.rateLimit > 0;
const redactionOn = (c: MdbConfig) => c.mongod.redactClientLogData;
const hotBackupOn = (c: MdbConfig) => c.backup.hot;

/** The Percona-only features enabled in this config — the config keys (for messages). */
export function psmdbFeatures(config: MdbConfig): string[] {
    const out: string[] = [];
    if (inMemoryOn(config)) out.push("mongod.storageEngine=inMemory");
    if (fcBisOn(config)) out.push("replicaSet.initialSyncMethod=fileCopyBased");
    if (redactionOn(config)) out.push("mongod.redactClientLogData");
    if (auditLogOn(config)) out.push("audit.destination");
    if (profilingOn(config)) out.push("profiling.mode");
    if (ldapOn(config)) out.push("ldap.servers");
    if (kerberosOn(config)) out.push("kerberos.keytab");
    if (awsIamOn(config)) out.push("awsIam.enabled");
    if (hotBackupOn(config)) out.push("backup.hot");
    return out;
}

/** Every Percona-only feature needs the `percona` edition. */
export function assertPsmdbEdition(config: MdbConfig): void {
    const features = psmdbFeatures(config);
    if (features.length && config.install.edition !== "percona") {
        throw new MdbError(
            `these features need Percona Server for MongoDB (${features.join(", ")}) — set install.edition = "percona"`,
            "PSMDB_EDITION",
        );
    }
}

/** The `authenticationMechanisms` setParameter implied by the auth features (PLAIN, GSSAPI, MONGODB-AWS). */
export function authMechanisms(config: MdbConfig): string[] {
    const out: string[] = [];
    if (ldapOn(config)) out.push("PLAIN");
    if (kerberosOn(config)) out.push("GSSAPI");
    if (awsIamOn(config)) out.push("MONGODB-AWS");
    return out;
}

const parseJson = (key: string, value: string): unknown => {
    try {
        return JSON.parse(value);
    } catch (err: any) {
        throw new MdbError(`${key} is not valid JSON — ${err?.message ?? err}`, "PSMDB_CONFIG_INVALID");
    }
};

/**
 * The `mongod.conf` fragments of the Percona features — merged into the document
 * by `mongodConf()`. Each capability reads its own section: `mongod.storageEngine`
 * / `mongod.inMemorySizeGB` / `mongod.redactClientLogData`, `audit`, `profiling`,
 * `ldap`, `awsIam`, `replicaSet.initialSyncMethod`.
 */
export function psmdbDoc(config: MdbConfig): Record<string, any> {
    const { audit, profiling, ldap, awsIam, mongod } = config;
    const doc: Record<string, any> = {};

    if (inMemoryOn(config)) {
        doc.storage = {
            engine: "inMemory",
            ...(mongod.inMemorySizeGB > 0 ? { inMemory: { engineConfig: { inMemorySizeGB: mongod.inMemorySizeGB } } } : {}),
        };
    }

    if (auditLogOn(config)) {
        if (audit.destination === "file") {
            if (!audit.path) {
                throw new MdbError(
                    'audit.destination = "file" needs audit.path (e.g. /var/log/mongodb/audit.json)',
                    "PSMDB_AUDIT_PATH",
                );
            }
            if (audit.format === "BSON" && audit.filter) {
                throw new MdbError('audit.format = "BSON" cannot be combined with audit.filter — use JSON', "PSMDB_AUDIT_FILTER");
            }
        }
        doc.auditLog = {
            destination: audit.destination,
            ...(audit.destination === "file" ? { format: audit.format, path: audit.path } : {}),
            ...(audit.filter ? { filter: parseJson("audit.filter", audit.filter) } : {}),
        };
    }

    const security: Record<string, any> = {};
    if (redactionOn(config)) security.redactClientLogData = true;

    if (ldapOn(config)) {
        security.ldap = {
            servers: ldap.servers,
            ...(ldap.transportSecurity === "tls" ? { transportSecurity: "tls" } : {}),
            ...(ldap.queryUser ? { queryUser: ldap.queryUser } : {}),
            ...(ldap.queryPassword ? { queryPassword: ldap.queryPassword } : {}),
            ...(ldap.userToDNMapping ? { userToDNMapping: parseJson("ldap.userToDNMapping", ldap.userToDNMapping) } : {}),
            ...(ldap.authzQueryTemplate ? { authz: { queryTemplate: ldap.authzQueryTemplate } } : {}),
        };
    }
    if (Object.keys(security).length) doc.security = security;

    if (profilingOn(config)) {
        if (profiling.rateLimit > 0 && profiling.mode !== "all") {
            throw new MdbError(
                'profiling.rateLimit needs profiling.mode = "all" — the rate limit samples the fast queries of the all mode',
                "PSMDB_PROFILING_RATE",
            );
        }
        doc.operationProfiling = {
            mode: profiling.mode,
            slowOpThresholdMs: profiling.slowOpThresholdMs,
            ...(profiling.rateLimit > 0 ? { rateLimit: profiling.rateLimit } : {}),
        };
    }

    const setParameter: Record<string, any> = {};
    const mechanisms = authMechanisms(config);
    if (mechanisms.length) setParameter.authenticationMechanisms = mechanisms.join(",");
    if (awsIamOn(config) && awsIam.stsHost) setParameter.awsStsHost = awsIam.stsHost;
    if (fcBisOn(config)) setParameter.initialSyncMethod = "fileCopyBased";
    if (Object.keys(setParameter).length) doc.setParameter = setParameter;

    return doc;
}

/**
 * The install steps for the Percona features that need the filesystem:
 * - audit file → the audit directory, owned by `mongodb`
 * - Kerberos → the keytab owned/readable by `mongodb`, `KRB5_KTNAME` in `/etc/default/mongod`
 * - in-memory engine → nothing (the data dir is left as is)
 */
export function psmdbSteps(config: MdbConfig): PlanStep[] {
    const { audit, kerberos } = config;
    const steps: PlanStep[] = [];

    if (auditLogOn(config) && audit.destination === "file") {
        const dir = dirname(audit.path);
        steps.push({
            id: "psmdb-audit-dir",
            title: `Create the audit log directory (${dir})`,
            command: `sudo install -d -o mongodb -g mongodb -m 750 ${shellQuote(dir)}`,
        });
    }

    if (kerberosOn(config)) {
        steps.push({
            id: "psmdb-kerberos-keytab",
            title: `Protect the Kerberos keytab and set KRB5_KTNAME in /etc/default/mongod`,
            command:
                `sudo chown mongodb:mongodb ${shellQuote(kerberos.keytab)} && sudo chmod 600 ${shellQuote(kerberos.keytab)} && ` +
                `(sudo grep -q '^KRB5_KTNAME=' /etc/default/mongod 2>/dev/null || echo ${shellQuote(`KRB5_KTNAME=${kerberos.keytab}`)} | sudo tee -a /etc/default/mongod > /dev/null)`,
        });
    }

    return steps;
}

/** One line per enabled Percona feature — printed by `mdb install --dry-run`. */
export function psmdbSummary(config: MdbConfig): string[] {
    const lines: string[] = [];
    const { audit, profiling, ldap, awsIam, kerberos, mongod } = config;
    if (ldapOn(config)) lines.push(`LDAP: ${ldap.servers}${ldap.authzQueryTemplate ? " (auth + authz)" : " (auth)"} → authenticationMechanisms PLAIN`);
    if (kerberosOn(config)) lines.push(`Kerberos: keytab ${kerberos.keytab} → authenticationMechanisms GSSAPI, KRB5_KTNAME in /etc/default/mongod`);
    if (awsIamOn(config)) lines.push(`AWS IAM: authenticationMechanisms MONGODB-AWS${awsIam.stsHost ? ` (STS ${awsIam.stsHost})` : ""}`);
    if (auditLogOn(config)) lines.push(`Auditing: ${audit.destination}${audit.destination === "file" ? ` ${audit.format} → ${audit.path}` : ""}`);
    if (redactionOn(config)) lines.push("Log redaction: on");
    if (inMemoryOn(config)) lines.push(`Storage engine: inMemory${mongod.inMemorySizeGB > 0 ? ` (${mongod.inMemorySizeGB} GB)` : ""}`);
    if (fcBisOn(config)) lines.push("Initial sync: fileCopyBased (FCBIS)");
    if (profilingOn(config)) lines.push(`Profiler: ${profiling.mode}, slowOpThresholdMs ${profiling.slowOpThresholdMs}${profiling.rateLimit > 0 ? `, rateLimit ${profiling.rateLimit}` : ""}`);
    if (hotBackupOn(config)) lines.push("Hot backup: `mdb backup` uses createBackup (PSMDB)");
    return lines;
}
