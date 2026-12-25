import { dirname } from "node:path";
import { MdbError } from "./errors";
import { shellQuote } from "./mongodConf";
import type { MdbConfig } from "./config";
import type { PlanStep } from "./install";

/**
 * **Percona Server for MongoDB** features — everything the comparison table
 * (https://docs.percona.com/percona-server-for-mongodb/8.0/comparison.html)
 * gives PSMDB over MongoDB Community Edition, under `[psmdb]`:
 *
 *   storageEngine = "inMemory"      Percona Memory Engine   (storage.engine)
 *   redactClientLogData = true      log redaction           (security.redactClientLogData)
 *   auditDestination = "file"       auditing                (auditLog)
 *   profilingMode = "all"           profiler + rate limit   (operationProfiling + rateLimit)
 *   ldapServers = …                 LDAP auth + authz       (security.ldap, setParameter PLAIN)
 *   kerberosKeytab = …              Kerberos (GSSAPI)       (KRB5_KTNAME, setParameter GSSAPI)
 *   awsIam = true                   AWS IAM (MONGODB-AWS)   (setParameter)
 *
 * Encryption at rest already lives in `[encryption]`; hot backup in `[backup] hot`.
 * All of it is PSMDB-only — enabling any of these on the `mongodb` edition is `PSMDB_EDITION`.
 */

const auditLogOn = (c: MdbConfig) => c.psmdb.auditDestination !== "";
const ldapOn = (c: MdbConfig) => c.psmdb.ldapServers !== "";
const kerberosOn = (c: MdbConfig) => c.psmdb.kerberosKeytab !== "";
const awsIamOn = (c: MdbConfig) => c.psmdb.awsIam;
const inMemoryOn = (c: MdbConfig) => c.psmdb.storageEngine === "inMemory";
const fcBisOn = (c: MdbConfig) => c.psmdb.initialSyncMethod === "fileCopyBased";
const profilingOn = (c: MdbConfig) => c.psmdb.profilingMode !== "off" || c.psmdb.profilingRateLimit > 0;
const redactionOn = (c: MdbConfig) => c.psmdb.redactClientLogData;
const hotBackupOn = (c: MdbConfig) => c.backup.hot;

/** The PSMDB features enabled in this config (for messages). */
export function psmdbFeatures(config: MdbConfig): string[] {
    const out: string[] = [];
    if (inMemoryOn(config)) out.push("storageEngine=inMemory");
    if (fcBisOn(config)) out.push("initialSyncMethod=fileCopyBased");
    if (redactionOn(config)) out.push("redactClientLogData");
    if (auditLogOn(config)) out.push("auditLog");
    if (profilingOn(config)) out.push("operationProfiling");
    if (ldapOn(config)) out.push("ldap");
    if (kerberosOn(config)) out.push("kerberos");
    if (awsIamOn(config)) out.push("awsIam");
    if (hotBackupOn(config)) out.push("backup.hot");
    return out;
}

/** Every PSMDB feature needs the `percona` edition. */
export function assertPsmdbEdition(config: MdbConfig): void {
    const features = psmdbFeatures(config);
    if (features.length && config.install.edition !== "percona") {
        throw new MdbError(
            `[psmdb] features (${features.join(", ")}) need Percona Server for MongoDB — set install.edition = "percona"`,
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
        throw new MdbError(`[psmdb] ${key} is not valid JSON — ${err?.message ?? err}`, "PSMDB_CONFIG_INVALID");
    }
};

/**
 * The `mongod.conf` fragments for the enabled PSMDB features — merged into the
 * document by `mongodConf()`.
 */
export function psmdbDoc(config: MdbConfig): Record<string, any> {
    const p = config.psmdb;
    const doc: Record<string, any> = {};

    if (inMemoryOn(config)) {
        doc.storage = {
            engine: "inMemory",
            ...(p.inMemorySizeGB > 0 ? { inMemory: { engineConfig: { inMemorySizeGB: p.inMemorySizeGB } } } : {}),
        };
    }

    if (auditLogOn(config)) {
        if (p.auditDestination === "file") {
            if (!p.auditPath) {
                throw new MdbError("[psmdb] auditDestination = \"file\" needs auditPath (e.g. /var/log/psmdb/audit.json)", "PSMDB_AUDIT_PATH");
            }
            if (p.auditFormat === "BSON" && p.auditFilter) {
                throw new MdbError("[psmdb] auditFormat = \"BSON\" cannot be combined with auditFilter — use JSON", "PSMDB_AUDIT_FILTER");
            }
        }
        doc.auditLog = {
            destination: p.auditDestination,
            ...(p.auditDestination === "file" ? { format: p.auditFormat, path: p.auditPath } : {}),
            ...(p.auditFilter ? { filter: parseJson("auditFilter", p.auditFilter) } : {}),
        };
    }

    const security: Record<string, any> = {};
    if (redactionOn(config)) security.redactClientLogData = true;

    if (ldapOn(config)) {
        if (!p.ldapAuthzQueryTemplate && !p.ldapQueryUser) {
            // authentication-only LDAP is valid; nothing more is required
        }
        security.ldap = {
            servers: p.ldapServers,
            ...(p.ldapTransportSecurity === "tls" ? { transportSecurity: "tls" } : {}),
            ...(p.ldapQueryUser ? { queryUser: p.ldapQueryUser } : {}),
            ...(p.ldapQueryPassword ? { queryPassword: p.ldapQueryPassword } : {}),
            ...(p.ldapUserToDNMapping ? { userToDNMapping: parseJson("ldapUserToDNMapping", p.ldapUserToDNMapping) } : {}),
            ...(p.ldapAuthzQueryTemplate ? { authz: { queryTemplate: p.ldapAuthzQueryTemplate } } : {}),
        };
    }
    if (Object.keys(security).length) doc.security = security;

    if (profilingOn(config)) {
        if (p.profilingRateLimit > 0 && p.profilingMode !== "all") {
            throw new MdbError(
                "[psmdb] profilingRateLimit needs profilingMode = \"all\" — the rate limit samples the fast queries of the all mode",
                "PSMDB_PROFILING_RATE",
            );
        }
        doc.operationProfiling = {
            mode: p.profilingMode,
            slowOpThresholdMs: p.slowOpThresholdMs,
            ...(p.profilingRateLimit > 0 ? { rateLimit: p.profilingRateLimit } : {}),
        };
    }

    const setParameter: Record<string, any> = {};
    const mechanisms = authMechanisms(config);
    if (mechanisms.length) setParameter.authenticationMechanisms = mechanisms.join(",");
    if (awsIamOn(config) && p.awsStsHost) setParameter.awsStsHost = p.awsStsHost;
    if (fcBisOn(config)) setParameter.initialSyncMethod = "fileCopyBased";
    if (Object.keys(setParameter).length) doc.setParameter = setParameter;

    return doc;
}

/**
 * The install steps for the PSMDB features that need the filesystem:
 * - audit file → the audit directory, owned by `mongodb`
 * - Kerberos → the keytab owned/readable by `mongodb`, `KRB5_KTNAME` in `/etc/default/mongod`
 * - in-memory engine → nothing (the data dir is left as is)
 */
export function psmdbSteps(config: MdbConfig): PlanStep[] {
    const p = config.psmdb;
    const steps: PlanStep[] = [];

    if (auditLogOn(config) && p.auditDestination === "file") {
        const dir = dirname(p.auditPath);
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
                `sudo chown mongodb:mongodb ${shellQuote(p.kerberosKeytab)} && sudo chmod 600 ${shellQuote(p.kerberosKeytab)} && ` +
                `(sudo grep -q '^KRB5_KTNAME=' /etc/default/mongod 2>/dev/null || echo ${shellQuote(`KRB5_KTNAME=${p.kerberosKeytab}`)} | sudo tee -a /etc/default/mongod > /dev/null)`,
        });
    }

    return steps;
}

/** The `mongosh` command that sets the Kerberos user in `$external`? Not needed — documented as a manual step. */
export function psmdbSummary(config: MdbConfig): string[] {
    const lines: string[] = [];
    const p = config.psmdb;
    if (ldapOn(config)) lines.push(`LDAP: ${p.ldapServers}${p.ldapAuthzQueryTemplate ? " (auth + authz)" : " (auth)"} → authenticationMechanisms PLAIN`);
    if (kerberosOn(config)) lines.push(`Kerberos: keytab ${p.kerberosKeytab} → authenticationMechanisms GSSAPI, KRB5_KTNAME in /etc/default/mongod`);
    if (awsIamOn(config)) lines.push(`AWS IAM: authenticationMechanisms MONGODB-AWS${p.awsStsHost ? ` (STS ${p.awsStsHost})` : ""}`);
    if (auditLogOn(config)) lines.push(`Auditing: ${p.auditDestination}${p.auditDestination === "file" ? ` ${p.auditFormat} → ${p.auditPath}` : ""}`);
    if (redactionOn(config)) lines.push("Log redaction: on");
    if (inMemoryOn(config)) lines.push(`Storage engine: inMemory${p.inMemorySizeGB > 0 ? ` (${p.inMemorySizeGB} GB)` : ""}`);
    if (fcBisOn(config)) lines.push("Initial sync: fileCopyBased (FCBIS)");
    if (profilingOn(config)) lines.push(`Profiler: ${p.profilingMode}, slowOpThresholdMs ${p.slowOpThresholdMs}${p.profilingRateLimit > 0 ? `, rateLimit ${p.profilingRateLimit}` : ""}`);
    if (hotBackupOn(config)) lines.push("Hot backup: `mdb backup` uses createBackup (PSMDB)");
    return lines;
}
