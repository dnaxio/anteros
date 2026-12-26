import type { MdbConfig } from "./config";
import { MdbError } from "./errors";
import { encryptionBlock, mongodConf } from "./mongodConf";
import { psmdbDoc } from "./psmdb";
import { destinationSettingsAt } from "./destination";

/**
 * `mdb config validate` — every cross-field rule, run **without sudo** and
 * without stopping at the first error: a devops editing `config.json` by hand
 * gets the whole list of what is wrong in one command.
 *
 * The rules are the same ones `mongodConf()` / the install plan enforce — this
 * only runs them one by one and collects the failures.
 */

export type ValidationIssue = { code: string; message: string };

function collect(issues: ValidationIssue[], run: () => void): void {
    try {
        run();
    } catch (err) {
        if (err instanceof MdbError) {
            if (!issues.some((issue) => issue.code === err.code)) {
                issues.push({ code: err.code, message: err.message });
            }
            return;
        }
        throw err;
    }
}

/** Every rule that fails on this config — empty = the config is valid. */
export function validateConfig(config: MdbConfig): ValidationIssue[] {
    const issues: ValidationIssue[] = [];
    const { mongod, tls, replicaSet, auth, firewall } = config;

    // log rotation
    collect(issues, () => {
        if (mongod.logRotate === "reopen" && !mongod.logAppend) {
            throw new MdbError(
                "mongod.logRotate is 'reopen' but mongod.logAppend is false — reopening the log file needs logAppend: true " +
                    "(otherwise mongod truncates it on start)",
                "LOG_ROTATE_APPEND_REQUIRED",
            );
        }
    });

    // TLS
    collect(issues, () => {
        if (tls.generate === "auto" && tls.mode === "disabled") {
            throw new MdbError(
                "tls.generate is 'auto' but tls.mode is 'disabled' — generated certificates need TLS on: set tls.mode (requireTLS)",
                "TLS_MODE_REQUIRED",
            );
        }
        if (tls.mode !== "disabled" && tls.generate !== "auto" && !tls.certificateKeyFile) {
            throw new MdbError(
                `tls.mode is '${tls.mode}' but tls.certificateKeyFile is empty — a TLS server needs a certificate ` +
                    '(set tls.generate = "auto" to have mdb generate it, or mdb tls generate)',
                "TLS_CERT_REQUIRED",
            );
        }
    });

    // FIPS (Percona)
    collect(issues, () => {
        if (!tls.fipsMode) return;
        if (config.install.edition !== "percona") {
            throw new MdbError(
                'tls.fipsMode requires Percona Server for MongoDB — MongoDB Community Edition has no FIPS mode (set install.edition = "percona")',
                "PSMDB_EDITION",
            );
        }
        if (tls.mode === "disabled") {
            throw new MdbError(
                "tls.fipsMode is true but tls.mode is 'disabled' — FIPS runs inside TLS: set tls.mode (requireTLS) and tls.certificateKeyFile",
                "FIPS_TLS_REQUIRED",
            );
        }
    });

    // replica set
    collect(issues, () => {
        if (replicaSet.name && !replicaSet.keyFile) {
            throw new MdbError("replicaSet.name is set but replicaSet.keyFile is empty", "REPLICA_KEY_REQUIRED");
        }
        if (replicaSet.name && auth.db !== "admin") {
            throw new MdbError(
                'replicaSet.name is set: the first user must be created in the "admin" database (localhost exception) — keep auth.db = "admin"',
                "REPLICA_AUTH_DB",
            );
        }
    });

    // firewall
    collect(issues, () => {
        if (firewall.enabled && !firewall.allow.length) {
            throw new MdbError(
                "firewall.enabled is true but firewall.allow is empty — give at least one CIDR (e.g. 10.0.0.0/8)",
                "FIREWALL_ALLOW_REQUIRED",
            );
        }
    });

    // [encryption] — edition guard (+ its own missing-file rules)
    collect(issues, () => encryptionBlock(config));

    // Percona features — edition guard, audit, profiler, JSON fields, in-memory engine…
    let psmdb: Record<string, any> | null = null;
    try {
        psmdb = psmdbDoc(config);
    } catch (err) {
        if (err instanceof MdbError) issues.push({ code: err.code, message: err.message });
        else throw err;
    }

    // [mongod.setParameter] against what the auth features already own
    collect(issues, () => {
        const owned = Object.keys((psmdb?.setParameter as Record<string, unknown> | undefined) ?? {});
        for (const name of Object.keys(config.mongod.setParameter ?? {})) {
            if (owned.includes(name)) {
                throw new MdbError(
                    `setParameter '${name}' is already set by an auth feature (ldap / kerberos / awsIam / fileCopyBased) — remove it from [mongod.setParameter] or turn the feature off`,
                    "SETPARAMETER_CONFLICT",
                );
            }
        }
    });

    // backup.destination — every destination: the fields its type needs
    for (let index = 0; index < config.backup.destination.length; index++) {
        const at = index;
        collect(issues, () => destinationSettingsAt(config, at));
    }

    // the whole render — catches the rules the individual checks above may not reach
    collect(issues, () => mongodConf(config));

    return issues;
}

/** One line per issue — what `mdb config validate` prints. */
export function formatIssues(issues: ValidationIssue[]): string {
    if (!issues.length) return "✓ config is valid";
    return issues.map((issue) => `✗ ${issue.message}  [${issue.code}]`).join("\n");
}
