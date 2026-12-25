import type { Platform } from "./detect";
import { EDITIONS, type MongoVersion } from "./versions";
import { assertSupportedTarget, versionResources } from "./resources";
import { defaultConfig, type MdbConfig } from "./config";
import { MdbError } from "./errors";
import { MONGOD_CONF_PATH, createAdminUserCommand, encryptionKeyCommand, mongodConf, shellQuote } from "./mongodConf";
import { backupInstallSteps, backupUninstallSteps, createBackupUserCommand } from "./backup";
import { replicaInitStep, replicaKeyfileStep } from "./replicaSet";
import { assertPsmdbEdition, psmdbSteps } from "./psmdb";
import { journalPath } from "./journal";
import { tlsCommonName, tlsDays, tlsDirectory, tlsGenerateScript, tlsHosts } from "./tls";

/**
 * Install plan — the official "Install MongoDB Community Edition on Debian" /
 * "…on Ubuntu" steps (MongoDB 8.0 manual), as data.
 *
 * Docs: https://www.mongodb.com/docs/v8.0/tutorial/install-mongodb-on-debian/
 *
 * The plan is a pure list of `{ id, title, command }`: `--dry-run` prints it,
 * `mdb install` runs it with bash. Keeping it data means the whole install is
 * testable without root, a Linux box, or apt.
 */

export type PlanStep = { id: string; title: string; command: string };

/** Where the APT entries live — exported so the CLI (and a test) can name them. */
export const KEYRING_DIR = "/usr/share/keyrings";
export const APT_SOURCES_DIR = "/etc/apt/sources.list.d";

/** `psmdb-80` / `psmdb-83` — the Percona repository name of a series. */
export function perconaRepoName(series: string): string {
    const repo = versionResources("percona", series).repo;
    if (repo.kind !== "percona") {
        throw new MdbError(`percona-release is Percona Server for MongoDB only — no repository for ${series}`, "EDITION_INVALID");
    }
    return repo.repoName;
}

/** `psmdb-80` / `psmdb-83` — the `percona-release enable psmdb-80 release` repository name (Percona only). */
export function perconaRepo(version: MongoVersion): string {
    if (version.edition !== "percona") {
        throw new MdbError(`percona-release is Percona Server for MongoDB only — ${version.edition} has its own APT repository`, "EDITION_INVALID");
    }
    return perconaRepoName(version.series);
}

/** `/usr/share/keyrings/mongodb-server-8.0.gpg` — the keyring of the MongoDB repository. */
export function keyringPath(version: MongoVersion): string {
    const repo = versionResources(version.edition, version.series).repo;
    if (repo.kind !== "mongodb") {
        throw new MdbError(`the MongoDB keyring is MongoDB Community Edition only — Percona uses percona-release`, "EDITION_INVALID");
    }
    return repo.keyring;
}

/** `/etc/apt/sources.list.d/mongodb-org-8.0.list` — the list file of the MongoDB repository. */
export function sourcesListPath(version: MongoVersion): string {
    const repo = versionResources(version.edition, version.series).repo;
    if (repo.kind !== "mongodb") {
        throw new MdbError(`the MongoDB list file is MongoDB Community Edition only — Percona uses percona-release`, "EDITION_INVALID");
    }
    return repo.listFile;
}

/** The APT line for this platform and series — URL and component come from the version's resources. */
export function repoLine(platform: Platform, version: MongoVersion): string {
    const repo = versionResources(version.edition, version.series).repo;
    if (repo.kind !== "mongodb") {
        throw new MdbError(`an APT list line is MongoDB Community Edition only — Percona uses percona-release`, "EDITION_INVALID");
    }
    return `deb [ signed-by=${repo.keyring} ] ${repo.baseUrl[platform.family]} ${platform.codename}/mongodb-org/${version.series} ${repo.component[platform.family]}`;
}

/**
 * The `apt-get install` command — the packages come from the version's resources
 * (`lib/resources.ts`): the metapackage when mongosh and the tools are wanted,
 * the component packages when one of them is left out.
 *
 * `install.shell = false` leaves mongosh out; `install.tools = false` leaves the
 * database-tools packages out.
 */
export function installCommand(version: MongoVersion, options: { shell?: boolean; tools?: boolean } = {}): string {
    const resources = versionResources(version.edition, version.series);
    const shell = options.shell !== false;
    const tools = options.tools !== false;
    const { bundle, core, shell: shellPackages, tools: toolPackages } = resources.packages;

    if (shell && tools) return `sudo apt-get install -y ${bundle}`;

    const packages = [...core, ...(shell ? shellPackages : []), ...(tools ? toolPackages : [])];
    return `sudo apt-get install -y ${packages.join(" ")}`;
}

/** `sudo tee /etc/mongod.conf` with the YAML document, as a heredoc. */
export function writeConfCommand(config: MdbConfig, authorization?: "disabled" | "enabled"): string {
    const yaml = mongodConf(config, authorization ? { authorization } : {});
    // the heredoc terminator must stand on its own line — YAML.stringify has no trailing newline
    return `sudo tee ${MONGOD_CONF_PATH} > /dev/null <<'EOF'\n${yaml.endsWith("\n") ? yaml : yaml + "\n"}EOF`;
}

/** `sudo apt-mark hold` on every installed `mongodb-*` package (`install.pin`). */
export function pinCommand(): string {
    return "sudo apt-mark hold $(dpkg-query -W -f='${Package}\\n' 'mongodb-*' 2>/dev/null)";
}

/** `ufw allow from <cidr> to any port <port> proto tcp`, one per allowed range. */
export function firewallCommands(config: MdbConfig): string[] {
    if (!config.firewall.allow.length) {
        throw new MdbError(
            "firewall.enabled is true but firewall.allow is empty — give at least one CIDR (e.g. 10.0.0.0/8)",
            "FIREWALL_ALLOW_REQUIRED",
        );
    }
    return config.firewall.allow.map(
        (cidr) => `sudo ufw allow from ${cidr} to any port ${config.mongod.port} proto tcp`,
    );
}

export type InstallPlanOptions = {
    platform: Platform;
    version: MongoVersion;
    /** Overrides `service.name` from the config. */
    serviceName?: string;
    /** The whole config — defaults to `defaultConfig()`. */
    config?: MdbConfig;
    /** `ExecStart` of the backup service unit (default `mdb backup run`). */
    backupExecStart?: string;
};

/**
 * The full install plan for a platform + version + config.
 *
 * With `auth.enabled`, the plan follows the MongoDB bootstrap: write the config
 * with `authorization: disabled`, start, create the admin user, write the final
 * config with `authorization: enabled`, restart.
 */
export function installPlan(options: InstallPlanOptions): PlanStep[] {
    const { platform, version } = options;
    const config = options.config ?? defaultConfig();
    const service = options.serviceName ?? config.service.name;
    // security.keyFile implies security.authorization — a replica set always runs with access control
    const replicaSet = Boolean(config.replicaSet.name);
    const auth = config.auth.enabled || replicaSet;
    // [psmdb] features require the percona edition — fail the plan before a single step runs
    assertPsmdbEdition(config);
    if (replicaSet && config.auth.db !== "admin") {
        throw new MdbError(
            "replicaSet.name is set: the first user must be created in the 'admin' database (localhost exception) — keep auth.db = \"admin\"",
            "REPLICA_AUTH_DB",
        );
    }

    const percona = version.edition === "percona";
    // the install resources of this exact edition + series (lib/resources.ts)
    const resources = versionResources(version.edition, version.series);
    assertSupportedTarget(resources, platform);
    // MongoDB Community: the signing keyring and the APT list file of the series
    const keyring = percona ? "" : keyringPath(version);
    const list = percona ? "" : sourcesListPath(version);
    const prerequisites = `sudo apt-get install -y ${resources.prerequisites.join(" ")}`;
    const repoSteps: PlanStep[] = percona
        ? [
              {
                  id: "prerequisites",
                  title: `Install the prerequisites (${resources.prerequisites.join(", ")})`,
                  command: prerequisites,
              },
              {
                  id: "percona-release",
                  title: "Install the Percona repository package",
                  command: `wget ${(resources.repo as { releaseUrl: string }).releaseUrl} && sudo dpkg -i percona-release_latest.$(lsb_release -sc)_all.deb`,
              },
              {
                  id: "percona-repo",
                  title: `Enable the Percona Server for MongoDB ${version.series} repository (${perconaRepo(version)})`,
                  command: `sudo percona-release enable ${perconaRepo(version)} release`,
              },
              {
                  id: "apt-update",
                  title: "Reload the package database",
                  command: "sudo apt-get update",
              },
              {
                  id: "install",
                  title: `Install ${EDITIONS.percona.label} ${version.series} (latest ${version.series})`,
                  command: installCommand(version, { shell: config.install.shell, tools: config.install.tools }),
              },
          ]
        : [
              {
                  id: "prerequisites",
                  title: `Install the prerequisites (${resources.prerequisites.join(", ")})`,
                  command: prerequisites,
              },
              {
                  id: "gpg-key",
                  title: `Import the MongoDB ${version.series} public GPG key`,
                  command: `curl -fsSL ${(resources.repo as { gpgKeyUrl: string }).gpgKeyUrl} | sudo gpg --batch --yes -o ${keyring} --dearmor`,
              },
              {
                  id: "apt-repo",
                  title: `Add the MongoDB ${version.series} APT repository (${platform.family} ${platform.codename})`,
                  command: `echo "${repoLine(platform, version)}" | sudo tee ${list}`,
              },
              {
                  id: "apt-update",
                  title: "Reload the package database",
                  command: "sudo apt-get update",
              },
              {
                  id: "install",
                  title: `Install MongoDB Community Edition ${version.series} (latest ${version.series})`,
                  command: installCommand(version, { shell: config.install.shell, tools: config.install.tools }),
              },
          ];

    const steps: PlanStep[] = [...repoSteps];

    if (config.install.pin) {
        steps.push({
            id: "pin",
            title: "Pin the MongoDB packages (apt-mark hold)",
            command: pinCommand(),
        });
    }

    if (config.firewall.enabled) {
        steps.push({
            id: "firewall",
            title: `Open port ${config.mongod.port} in ufw for ${config.firewall.allow.join(", ")}`,
            command: firewallCommands(config).join(" && "),
        });
    }

    if (config.encryption.enabled && config.encryption.type === "keyfile") {
        steps.push({
            id: "encryption-key",
            title: `Create the encryption key file (${config.encryption.keyFile})`,
            command: encryptionKeyCommand(config),
        });
    }

    // Replica set: the shared keyfile — generated once, before the config that points to it
    if (replicaSet) steps.push(replicaKeyfileStep(config));

    // PSMDB features that need the filesystem (audit dir, Kerberos keytab env)
    steps.push(...psmdbSteps(config));

    // TLS — `tls.generate = auto`: the CA and the server certificate are generated before the conf
    // that points at them (idempotent: an existing server.pem is left alone)
    if (config.tls.generate === "auto" && config.tls.mode !== "disabled") {
        const dir = tlsDirectory(config);
        const hosts = tlsHosts(config);
        steps.push({
            id: "tls-certificates",
            title: `Generate the TLS certificates in ${dir} (CA + server.pem, SAN ${hosts.join(", ")})`,
            // heredoc (like the mongod.conf step) — the plan stays readable in --dry-run
            command:
                `sudo bash <<'EOF'\n` +
                tlsGenerateScript({
                    dir,
                    hosts,
                    cn: tlsCommonName(config),
                    days: tlsDays(config),
                    client: false,
                    skipExisting: true,
                }) +
                `\nEOF`,
        });
    }

    // First boot: authorization disabled when an admin user has to be created
    // (there is no user yet to authenticate as) — otherwise the final config.
    // A replica set is the exception: keyFile implies authorization, the first user
    // is created through the localhost exception instead of a disabled-authorization boot.
    steps.push({
        id: "mongod-conf",
        title: auth && !replicaSet ? `Write ${MONGOD_CONF_PATH} (authorization disabled — bootstrap)` : `Write ${MONGOD_CONF_PATH} from the mdb config`,
        command: writeConfCommand(config, auth && !replicaSet ? "disabled" : undefined),
    });

    steps.push({
        id: "start",
        title: config.service.enabled
            ? `Enable and start the ${service} service`
            : `Start the ${service} service`,
        command: config.service.enabled
            ? `sudo systemctl daemon-reload && sudo systemctl enable --now ${service}`
            : `sudo systemctl daemon-reload && sudo systemctl start ${service}`,
    });

    // Replica set: initiate it (rs.initiate) and wait for PRIMARY — before any user exists
    if (replicaSet) steps.push(replicaInitStep(config));

    if (auth) {
        steps.push({
            id: "admin-user",
            title: replicaSet
                ? `Create the admin user '${config.auth.username}' via the localhost exception (db ${config.auth.db})`
                : `Create the admin user '${config.auth.username}' (db ${config.auth.db})`,
            command: createAdminUserCommand(config),
        });
        // dedicated backup user (roles backup + restore) — while authorization is disabled (standalone)
        // or authenticated as the admin (replica set: the localhost exception is closed by now)
        if (config.backup.enabled && config.backup.username && config.backup.username !== config.auth.username) {
            steps.push({
                id: "backup-user",
                title: `Create the backup user '${config.backup.username}' (roles backup + restore, db ${config.backup.authDb || config.auth.db})`,
                command: createBackupUserCommand(config, { authenticate: replicaSet }),
            });
        }
        if (!replicaSet) {
            steps.push({
                id: "mongod-conf-auth",
                title: `Write ${MONGOD_CONF_PATH} with authorization: enabled`,
                command: writeConfCommand(config, "enabled"),
            });
            steps.push({
                id: "restart",
                title: `Restart the ${service} service to enable authorization`,
                command: `sudo systemctl restart ${service}`,
            });
        }
    }

    // Archive backups — a systemd timer running `mdb backup run` on the schedule
    if (config.backup.enabled) {
        steps.push(...backupInstallSteps(config, options.backupExecStart ?? "mdb backup run"));
    }

    return steps;
}

/**
 * The uninstall plan — stop, purge the packages, delete data + the APT entry.
 *
 * By default the **data** (dbpath, logs) goes, but the config, the keyfiles, the backup
 * archives and the DuckDB journal are kept. `purge: true` (`mdb uninstall --purge`) removes
 * those too: `/etc/mdb`, the keyfiles, the journal, the backup directory, `/etc/default/mongod`.
 */
export type UninstallOptions = {
    version: MongoVersion;
    serviceName?: string;
    dbpath?: string;
    edition?: string;
    config?: MdbConfig;
    /** Also delete the config, the keyfiles, the journal and the backup archives. */
    purge?: boolean;
};

/** What `mdb uninstall` leaves on disk unless `--purge` is passed — for the `--dry-run` output. */
export function uninstallKept(config?: MdbConfig): Array<{ label: string; path: string }> {
    if (!config) return [];
    const kept: Array<{ label: string; path: string }> = [];
    if (config.backup.enabled) kept.push({ label: "backup archives", path: config.backup.directory });
    kept.push({ label: "journal", path: journalPath(config.state.path || undefined) });
    if (config.replicaSet.keyFile) kept.push({ label: "replica set keyfile", path: config.replicaSet.keyFile });
    if (config.encryption.enabled && config.encryption.type === "keyfile" && config.encryption.keyFile) {
        kept.push({ label: "encryption keyfile", path: config.encryption.keyFile });
    }
    if (config.psmdb.kerberosKeytab) kept.push({ label: "Kerberos keytab", path: config.psmdb.kerberosKeytab });
    return kept;
}

export function uninstallPlan(options: UninstallOptions): PlanStep[] {
    const service = options.serviceName ?? "mongod";
    const dbpath = options.dbpath ?? "/var/lib/mongodb";
    const config = options.config;
    const percona = (options.edition ?? options.version.edition) === "percona";
    const backupSteps = config?.backup.enabled ? backupUninstallSteps() : [];

    const steps: PlanStep[] = [
        ...backupSteps,
        { id: "stop", title: `Stop the ${service} service`, command: `sudo systemctl stop ${service}` },
    ];

    if (percona) {
        steps.push(
            {
                id: "purge",
                title: "Remove the Percona Server for MongoDB packages",
                command: "sudo apt-get purge -y 'percona-server-mongodb*'",
            },
            {
                id: "telemetry",
                title: "Stop and remove the Percona telemetry agent (percona-telemetry-agent, a mandatory dependency)",
                command:
                    "sudo systemctl disable --now percona-telemetry-agent 2>/dev/null || true; " +
                    "sudo apt-get purge -y percona-telemetry-agent 2>/dev/null || true; " +
                    "sudo apt-get autoremove -y",
            },
            {
                id: "repo",
                title: "Disable the Percona repository",
                command: `sudo percona-release disable ${perconaRepoName(options.version.series)}`,
            },
            {
                id: "release",
                title: "Remove the percona-release package and its repository entry",
                command:
                    "sudo apt-get purge -y percona-release 2>/dev/null || true; " +
                    "sudo rm -f /etc/apt/sources.list.d/percona-release.list",
            },
        );
    } else {
        steps.push(
            { id: "purge", title: "Remove the MongoDB packages", command: "sudo apt-get purge -y 'mongodb-org*'" },
            {
                id: "repo",
                title: "Remove the APT repository and the GPG key",
                command: `sudo rm -f ${sourcesListPath(options.version)} ${keyringPath(options.version)}`,
            },
        );
    }

    steps.push({
        id: "data",
        title: `Delete the data directory (${dbpath}) and /var/log/mongodb`,
        command: `sudo rm -rf ${dbpath} /var/log/mongodb`,
    });

    if (options.purge) {
        steps.push({
            id: "purge-config",
            title: "Delete the mdb config directory (/etc/mdb — config.json, mdb.schema.json, backup.env)",
            command: "sudo rm -rf /etc/mdb",
        });

        const keyfiles = [
            config?.replicaSet.keyFile || "",
            config?.encryption.enabled && config.encryption.type === "keyfile" ? config.encryption.keyFile : "",
        ].filter(Boolean);
        if (keyfiles.length) {
            steps.push({
                id: "purge-keyfiles",
                title: `Delete the keyfile(s) (${keyfiles.join(", ")})`,
                command: `sudo rm -f ${keyfiles.map(shellQuote).join(" ")}`,
            });
        }

        const journal = journalPath(config?.state.path || undefined);
        steps.push({
            id: "purge-journal",
            title: `Delete the DuckDB journal (${journal})`,
            command: `rm -f ${shellQuote(journal)} ${shellQuote(`${journal}.wal`)}`,
        });

        if (config?.backup.directory) {
            steps.push({
                id: "purge-backup",
                title: `Delete the backup archives directory (${config.backup.directory})`,
                command: `sudo rm -rf ${shellQuote(config.backup.directory)}`,
            });
        }

        if (config?.psmdb.kerberosKeytab) {
            steps.push({
                id: "purge-default",
                title: "Delete /etc/default/mongod (KRB5_KTNAME) and the Kerberos keytab",
                command: `sudo rm -f /etc/default/mongod ${shellQuote(config.psmdb.kerberosKeytab)}`,
            });
        }
    }

    return steps;
}
