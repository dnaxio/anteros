import { Command } from "commander";
import { join, resolve } from "node:path";
import { MdbError } from "./errors";
import { EDITIONS, parseEdition, parseMongoVersion } from "./versions";
import {
    CONFIG_KEYS,
    configPath,
    configPathInfo,
    defaultConfig,
    formatConfig,
    getConfigValue,
    readConfig,
    setConfigValue,
    writeConfig,
    type MdbConfig,
} from "./config";
import { detectPlatform } from "./detect";
import { installPlan, uninstallKept, uninstallPlan, type PlanStep } from "./install";
import {
    backupArchiveName,
    backupExecStart,
    backupInstallSteps,
    backupUninstallSteps,
    listBackups,
    parseBackupSchedule,
    isHotArchive,
    resolveArchivePath,
    restoreBackup,
    runBackup,
} from "./backup";
import { backupSummary, journalPath, listBackupRuns, listRestoreRuns } from "./journal";
import { shellQuote } from "./mongodConf";
import { SECRET_NAMES, deleteSecret, getSecret, listSecrets, setSecret } from "./secrets";
import { psmdbSummary } from "./psmdb";
import { configSchema, writeSchema } from "./schema";
import { PROJECT_CONFIG_FILE, canonicalKey, projectConfigPath } from "./config";
import {
    ENCRYPTION_KEY_BYTES,
    KEYFILE_BYTES,
    assertKeyfilePath,
    keyfileState,
    keyfileSudoCommand,
    writeEncryptionKey,
    writeKeyfile,
} from "./keyfile";
import { deployHosts, deployPlan, flattenDeployPlan, runDeploy } from "./deploy";
import { DEFAULT_LOG_LINES, logsCommand } from "./logs";
import { shellCommand } from "./shell";
import { doctorOk, execCapture, runDoctor } from "./doctor";
import {
    assertRemovableMember,
    assertReplicaMember,
    assertReplicaSetEnabled,
    parseReplicaStatus,
    replicaAddCommand,
    replicaRemoveCommand,
    replicaStatusCommand,
    replicaStepdownCommand,
} from "./replicaSet";
import { connectionString, serviceCommand, statusCommand, type ServiceAction } from "./service";
import { pingLine, pingServer, waitForPing } from "./status";
import { sendArchive, destinationEnabled, destinationTarget, destinationTargets } from "./destination";
import { formatIssues, validateConfig } from "./validate";
import { applySummary, runApply } from "./apply";
import { COMPLETION_SHELLS, completionScript, parseCompletionShell } from "./completion";
import {
    assertTlsDir,
    tlsCommonName,
    tlsDays,
    tlsDirectory,
    tlsDirWritable,
    tlsGenerateScript,
    tlsGenerateSteps,
    tlsHosts,
    tlsPaths,
} from "./tls";
import {
    assertDatabaseName,
    assertNotAdminUser,
    assertUserName,
    createUserCommand,
    dropUserCommand,
    generateUserPassword,
    grantRolesCommand,
    listUsersCommand,
    parseUserList,
    parseUserRoles,
    type UserRole,
} from "./users";

/**
 * The `mdb` command line — built with **commander**.
 *
 *   mdb install [--edition mongodb|percona] [--version 8.0|8.3] [--dry-run]
 *   mdb start | stop | restart
 *   mdb status
 *   mdb uninstall [--dry-run] [--yes]
 *   mdb config  (path | init | show | get <key> | set <key> <value>)
 *
 * `createProgram(version)` returns the tree so a test can inspect it without
 * running a process; the bin only loads the version and calls `parseAsync`.
 */

/** Run one shell command (inherits stdio) and return its exit code. */
async function runShell(command: string): Promise<number> {
    const child = Bun.spawn(["bash", "-c", command], { stdout: "inherit", stderr: "inherit", stdin: "inherit" });
    return await child.exited;
}

/** Print a plan as a numbered list (dry-run, or the header of a real run). */
export function formatPlan(plan: PlanStep[]): string {
    return plan
        .map((step, index) => `${String(index + 1).padStart(2)}. ${step.title}\n    ${step.command}`)
        .join("\n");
}

/** Truthy when the user asked for a non-interactive "yes" — `MDB_YES=1 mdb uninstall`. */
function assumeYes(): boolean {
    return /^(1|true|yes|y|on)$/i.test((process.env.MDB_YES ?? "").trim());
}

async function confirm(question: string): Promise<boolean> {
    if (assumeYes()) {
        console.log(`${question} [y/N] y (MDB_YES)`);
        return true;
    }
    if (!process.stdin.isTTY) {
        throw new MdbError(
            "non-interactive shell — pass --yes (or MDB_YES=1) to confirm this command without a prompt",
            "CONFIRM_REQUIRED",
        );
    }
    process.stdout.write(`${question} [y/N] `);
    const reader = Bun.stdin.stream().getReader();
    let buffer = "";
    for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += new TextDecoder().decode(value);
        if (buffer.includes("\n")) break;
    }
    await reader.cancel().catch(() => {});
    return /^y(es)?$/i.test(buffer.trim());
}

/** Run every step in order; stop at the first failure. */
async function runPlan(plan: PlanStep[]): Promise<void> {
    for (const step of plan) {
        console.log(`\n▶ ${step.title}`);
        console.log(`  $ ${step.command}`);
        const code = await runShell(step.command);
        if (code !== 0) {
            throw new MdbError(`step '${step.id}' failed (exit ${code}): ${step.command}`, "STEP_FAILED");
        }
    }
}

/** The backup service `ExecStart` — the CLI, `--config <file>` pinned so the timer reads the same config. */
function backupExecFor(configFile: string): string {
    return `${backupExecStart()} --config ${shellQuote(configFile)}`;
}

/** `1536` → `1.5 KB` — for the archive sizes. */
function formatBytes(bytes: number): string {
    if (bytes < 1024) return `${bytes} B`;
    const units = ["KB", "MB", "GB", "TB"];
    let value = bytes / 1024;
    let unit = 0;
    while (value >= 1024 && unit < units.length - 1) {
        value /= 1024;
        unit++;
    }
    return `${value.toFixed(value < 10 ? 1 : 0)} ${units[unit]}`;
}

/** A config value as the CLI prints it: an array or an object as JSON, the rest as-is. */
function displayValue(value: unknown): string {
    if (Array.isArray(value)) return `[${value.map((item) => JSON.stringify(item)).join(", ")}]`;
    if (value !== null && typeof value === "object") return JSON.stringify(value);
    if (value === undefined) return "(unset)";
    return String(value);
}

function configOptionOf(command: Command): string | undefined {
    const globals = command.optsWithGlobals?.() ?? command.opts?.() ?? {};
    return typeof globals.config === "string" ? globals.config : undefined;
}

export function createProgram(version: string): Command {
    const program = new Command();

    program
        .name("mdb")
        .description("Manage MongoDB Community Edition 8.x on Debian and Ubuntu Linux servers")
        .version(version, "-V, --version", "print the mdb version")
        .option("--config <path>", "path to the JSON config file (default: ~/.config/mdb/config.json)")
        // Options after a subcommand belong to that subcommand — so `install --version 8`
        // is the MongoDB version, not the global `-V, --version` (commander would print the
        // mdb version and exit).
        .enablePositionalOptions()
        .showHelpAfterError()
        .addHelpText(
            "after",
            `
Examples:
  $ mdb install                      # MongoDB Community 8.0 (the latest patch of the series), Debian or Ubuntu
  $ mdb install --version 8.3        # the 8.3 series (MongoDB Community or Percona)
  $ mdb install --edition percona --version 8.3   # Percona Server for MongoDB 8.3
  $ mdb install --dry-run            # print the plan, change nothing
  $ mdb backup                       # one archive now (mongodump --archive) + retention
  $ mdb backup restore <archive>     # restore an archive (mongorestore --drop)
  $ mdb deploy                        # push the config + keyfile, run mdb install on every ssh host
  $ mdb doctor                        # preflight checks (OS, systemd, port, disk, …)
  $ mdb shell                         # mongosh with the right host/port/credentials
  $ mdb logs --follow                 # follow the mongod log
  $ mdb logs --journal --since 1h --grep error   # journal, last hour, errors only
  $ mdb apply --dry-run               # converge mongod.conf + service, report only
  $ mdb config validate               # every cross-field rule, no sudo
  $ mdb status --json --wait 30       # readiness probe for CI
  $ mdb keyfile generate              # a replica set keyfile (756 random bytes, base64, 0400)
  $ mdb restart
  $ mdb config set install.version 8.3
  $ mdb config set backup.destination.0.type s3      # backup.destination.<n>.* — the destinations array
  $ mdb config show`,
        );

    // ── install ───────────────────────────────────────────────────────────
    program
        .command("install")
        .description("Install MongoDB 8.x — MongoDB Community Edition or Percona Server for MongoDB (Debian, Ubuntu)")
        .option("--config <path>", "path to the JSON config file")
        .option("--edition <edition>", "mongodb (Community Edition) | percona (Percona Server for MongoDB)")
        .option("--version <version>", "MongoDB series: 8.0 or 8.3 (both editions)")
        .option("--dry-run", "print the plan, change nothing")
        .action(async (options: { edition?: string; version?: string; dryRun?: boolean }, command: Command) => {
            const { config, path: configFile } = await readConfig(configOptionOf(command));
            const edition = options.edition ? parseEdition(options.edition) : config.install.edition;
            config.install.edition = edition;
            const mongo = parseMongoVersion(options.version ?? config.install.version, edition);
            const platform = await detectPlatform();
            const plan = installPlan({ platform, version: mongo, config, backupExecStart: backupExecFor(configFile) });
            const product = EDITIONS[mongo.edition].label;

            if (options.dryRun) {
                console.log(`${product} ${mongo.label} on ${platform.family} ${platform.codename} (${platform.arch})\n`);
                for (const line of psmdbSummary(config)) console.log(`  · ${line}`);
                if (psmdbSummary(config).length) console.log("");
                console.log(formatPlan(plan));
                return;
            }

            console.log(`Installing ${product} ${mongo.label} on ${platform.family} ${platform.codename} (${platform.arch})`);
            await runPlan(plan);
            console.log(`\n✓ ${product} ${mongo.label} installed — ${connectionString(config.mongod.port, config.mongod.bindIp)}`);
        });

    // ── start / stop / restart ────────────────────────────────────────────
    for (const action of ["start", "stop", "restart"] as ServiceAction[]) {
        program
            .command(action)
            .description(`${action === "start" ? "Start" : action === "stop" ? "Stop" : "Restart"} the mongod service`)
            .option("--config <path>", "path to the JSON config file")
            .action(async (_options: unknown, command: Command) => {
                const { config } = await readConfig(configOptionOf(command));
                const code = await runShell(serviceCommand(action, config.service.name));
                process.exitCode = code;
            });
    }

    // ── status ────────────────────────────────────────────────────────────
    program
        .command("status")
        .description("Show the mongod service state, ping MongoDB with mongosh and print the connection string (--json for scripts, --wait to poll)")
        .option("--config <path>", "path to the JSON config file")
        .option("--no-ping", "skip the mongosh ping (service state only)")
        .option("--wait <seconds>", "poll the ping up to <seconds> until MongoDB answers (readiness probe)")
        .option("--json", "print {service, connection, ping} as JSON")
        .action(async (options: { ping?: boolean; wait?: string; json?: boolean }, command: Command) => {
            const { config } = await readConfig(configOptionOf(command));
            const waitSeconds = options.wait === undefined ? undefined : Number(options.wait);
            if (waitSeconds !== undefined && (!Number.isInteger(waitSeconds) || waitSeconds < 0 || waitSeconds > 3600)) {
                throw new MdbError(`--wait must be an integer between 0 and 3600 (got '${options.wait}')`, "CONFIG_INVALID");
            }

            const password = options.ping === false
                ? ""
                : config.auth.password || (await getSecret("auth.password")) || process.env.MDB_ADMIN_PASSWORD || "";

            if (options.json) {
                const state = await execCapture(`systemctl is-active ${config.service.name}`);
                const active = state.out.trim().split(/\r?\n/)[0] === "active";
                const ping = options.ping === false
                    ? { state: "skipped" as const, detail: "not tested (--no-ping)" }
                    : await (waitSeconds !== undefined
                          ? waitForPing(config, { password, timeoutSeconds: waitSeconds })
                          : pingServer(config, { password }));
                console.log(
                    JSON.stringify(
                        {
                            service: { name: config.service.name, active, state: state.out.trim() || (active ? "active" : "inactive") },
                            connection: connectionString(config.mongod.port, config.mongod.bindIp),
                            ping,
                        },
                        null,
                        2,
                    ),
                );
                process.exitCode = active && ping.state !== "fail" ? 0 : 1;
                return;
            }

            const code = await runShell(statusCommand(config.service.name));
            console.log(`\nConnection: ${connectionString(config.mongod.port, config.mongod.bindIp)}`);
            let ok = code === 0;
            if (options.ping !== false) {
                const result = waitSeconds !== undefined
                    ? await waitForPing(config, { password, timeoutSeconds: waitSeconds })
                    : await pingServer(config, { password });
                console.log(pingLine(result));
                if (result.state === "fail") ok = false;
            }
            process.exitCode = ok ? 0 : 1;
        });

    // ── apply (converge mongod.conf + service to the config) ──────────────
    program
        .command("apply")
        .description("Converge the server to this config: rewrite /etc/mongod.conf only if it changed, then restart (or start) mongod — idempotent")
        .option("--config <path>", "path to the JSON config file")
        .option("--dry-run", "report what would change, change nothing")
        .option("--json", "print {ok, changed, actions} as JSON")
        .action(async (options: { dryRun?: boolean; json?: boolean }, command: Command) => {
            const { config } = await readConfig(configOptionOf(command));
            const result = await runApply(config, { dryRun: options.dryRun === true });
            if (options.json) console.log(JSON.stringify(result, null, 2));
            else console.log(applySummary(result, options.dryRun === true));
            if (!result.ok) process.exitCode = 1;
        });

    // ── uninstall ─────────────────────────────────────────────────────────
    program
        .command("uninstall")
        .description("Remove MongoDB from this machine — packages, service, data directory, APT repository (--purge: also the config, keyfiles, journal and archives)")
        .option("--config <path>", "path to the JSON config file")
        .option("--purge", "also delete /etc/mdb, the keyfiles, the DuckDB journal and the backup archives")
        .option("--dry-run", "print the plan, change nothing")
        .option("--yes", "do not ask for confirmation")
        .action(async (options: { purge?: boolean; dryRun?: boolean; yes?: boolean }, command: Command) => {
            const { config } = await readConfig(configOptionOf(command));
            const purge = options.purge === true;
            const plan = uninstallPlan({
                version: parseMongoVersion(config.install.version, config.install.edition),
                serviceName: config.service.name,
                dbpath: config.mongod.dbPath,
                edition: config.install.edition,
                config,
                purge,
            });
            if (options.dryRun) {
                console.log(formatPlan(plan));
                if (!purge) {
                    const kept = uninstallKept(config);
                    if (kept.length) {
                        console.log("\nKept (pass --purge to delete them):");
                        for (const item of kept) console.log(`  keep  ${item.label} — ${item.path}`);
                    }
                }
                return;
            }
            const question = purge
                ? "Remove MongoDB, its data directory, its APT repository — and the config, keyfiles, journal and backup archives (--purge)?"
                : "Remove MongoDB, its data directory and its APT repository? (the config, keyfiles, journal and archives are kept — use --purge to delete them)";
            if (!options.yes && !(await confirm(question))) {
                console.log("Aborted.");
                return;
            }
            await runPlan(plan);
            console.log(purge ? "\n✓ MongoDB removed (purged)" : "\n✓ MongoDB removed");
        });

    // ── config (JSON file + schema) ───────────────────────────────────────
    const config = program
        .command("config")
        .description("Read, validate and write the JSON config file (path, validate, init, schema, show, get, set)")
        .option("--config <path>", "path to the JSON config file")
        .action(async (_options: unknown, command: Command) => {
            const loaded = await readConfig(configOptionOf(command));
            console.log(loaded.exists ? loaded.text!.trimEnd() : formatConfig(loaded.config).trimEnd());
        });

    config
        .command("path")
        .description("Print the config file that would be used, and WHY (--config, MDB_CONFIG, ./config.json found upwards, then ~/.config/mdb/config.json)")
        .option("--config <path>", "path to the JSON config file")
        .option("--json", "print {path, source, projectDir, global, globalExists} as JSON")
        .action((options: { json?: boolean }, command: Command) => {
            const info = configPathInfo(configOptionOf(command));
            if (options.json) {
                console.log(JSON.stringify(info, null, 2));
                return;
            }
            const why: Record<string, string> = {
                override: "--config",
                env: "MDB_CONFIG",
                project: `project config, found from ${info.projectDir ?? ""}`,
                xdg: "global default",
            };
            console.log(`${info.path}   (${why[info.source]})`);
            if (info.source === "project" && info.globalExists) {
                console.log(`  ${info.global} exists too — ignored while the project config.json is present`);
            }
            if (info.source === "xdg") {
                console.log(`  no project config.json found from ${resolve(".")} upwards`);
            }
        });

    config
        .command("validate")
        .description("Check every cross-field rule of the config (TLS, replica set, Percona features, log rotation, setParameter…) — no sudo")
        .option("--config <path>", "path to the JSON config file")
        .option("--json", "print {valid, issues:[{code, message}]} as JSON")
        .action(async (options: { json?: boolean }, command: Command) => {
            const { config: cfg, path: file } = await readConfig(configOptionOf(command));
            const issues = validateConfig(cfg);
            if (options.json) {
                console.log(JSON.stringify({ valid: issues.length === 0, path: file, issues }, null, 2));
            } else {
                console.log(formatIssues(issues));
                if (issues.length) console.log(`${file} — ${issues.length} error(s)`);
            }
            if (issues.length) process.exitCode = 1;
        });

    config
        .command("init [dir]")
        .description(
            "Create the JSON config (defaults) + mdb.schema.json next to it — no argument: ~/.config/mdb/config.json, " +
                `a directory: <dir>/${PROJECT_CONFIG_FILE}, a .json path: that file`,
        )
        .option("--config <path>", "path to the JSON config file")
        .option("--local", `write ./${PROJECT_CONFIG_FILE} in the current directory instead of ~/.config/mdb/`)
        .option("--force", "overwrite an existing file")
        .action(async (dir: string | undefined, options: { local?: boolean; force?: boolean }, command: Command) => {
            const explicit = configOptionOf(command);
            let path = explicit;
            let project = false;
            if (!path && dir) {
                const target = resolve(dir);
                path = target.endsWith(".json") ? target : join(target, PROJECT_CONFIG_FILE);
                project = !target.endsWith(".json");
            } else if (!path && options.local) {
                path = projectConfigPath();
                project = true;
            }

            const loaded = await readConfig(path);
            if (loaded.exists && !options.force) {
                throw new MdbError(`${loaded.path} already exists — use --force to overwrite it`, "CONFIG_EXISTS");
            }
            const file = await writeConfig(defaultConfig(), path);
            const schemaFile = await writeSchema(file);
            console.log(`✓ wrote ${file}`);
            console.log(`✓ wrote ${schemaFile} (the $schema of the config points at it)`);
            if (project) {
                console.log(`  project config — picked up automatically by mdb run from ${file.slice(0, -PROJECT_CONFIG_FILE.length)} (or below)`);
            }
        });

    config
        .command("schema")
        .description("Print the JSON Schema of the config (draft 2020-12) — completion and validation for editors")
        .option("--out <file>", "write the schema to this file instead of stdout")
        .action(async (options: { out?: string }) => {
            const schema = `${JSON.stringify(configSchema(), null, 2)}\n`;
            if (options.out) {
                await Bun.write(options.out, schema);
                console.log(`✓ wrote ${options.out}`);
            } else {
                process.stdout.write(schema);
            }
        });

    config
        .command("show")
        .description("Print the effective config as JSON")
        .option("--config <path>", "path to the JSON config file")
        .action(async (_options: unknown, command: Command) => {
            const loaded = await readConfig(configOptionOf(command));
            console.log(formatConfig(loaded.config).trimEnd());
        });

    config
        .command("get <key>")
        .description(`Print one key — ${Object.keys(CONFIG_KEYS).join(", ")}, backup.destination[.<n>.<field>]`)
        .option("--config <path>", "path to the JSON config file")
        .action(async (key: string, _options: unknown, command: Command) => {
            const { config: cfg } = await readConfig(configOptionOf(command));
            console.log(displayValue(getConfigValue(cfg, key)));
        });

    config
        .command("set <key> <value>")
        .description(`Set one key — ${Object.keys(CONFIG_KEYS).join(", ")}, backup.destination[.<n>.<field>]`)
        .option("--config <path>", "path to the JSON config file")
        .action(async (key: string, value: string, _options: unknown, command: Command) => {
            const path = configOptionOf(command);
            const { config: cfg, path: file } = await readConfig(path);
            setConfigValue(cfg, key, value);
            const written = await writeConfig(cfg, path);
            await writeSchema(written);
            console.log(`✓ ${canonicalKey(key)} = ${displayValue(getConfigValue(cfg, key))}  (${written})`);
            if (key === "backup.password" || key === "auth.password") {
                console.log(`  (${key} is written in plain text in the config — prefer \`mdb secret set ${key} …\`, or the environment)`);
            }
        });

    // ── backup (archive dumps + retention, on a systemd timer) ────────────
    /** `mdb backup` and `mdb backup run` — one archive now, then the retention. */
    const runBackupAction = async (command: Command): Promise<void> => {
        const { config } = await readConfig(configOptionOf(command));
        const result = await runBackup(config, { journalPath: config.state.path || undefined });
        console.log(`✓ archive ${result.archive} (${formatBytes(result.bytes)})`);
        if (result.destination) console.log(`  sent → ${result.destination}`);
        if (result.pruned.length) {
            console.log(`  removed ${result.pruned.length} old archive(s): ${result.pruned.join(", ")}`);
        }
        console.log(`  ${result.kept} archive(s) kept (backup.keep = ${config.backup.keep})`);
    };

    const backup = program
        .command("backup")
        .description("Archive backups: backup (run now), run, send (sftp / s3 destination), list, restore, history, install the timer, uninstall the timer")
        .option("--config <path>", "path to the JSON config file")
        .action(async (_options: unknown, command: Command) => {
            await runBackupAction(command);
        });

    backup
        .command("run")
        .description("Archive the database now (mongodump --archive) and apply the retention (backup.keep)")
        .option("--config <path>", "path to the JSON config file")
        .action(async (_options: unknown, command: Command) => {
            await runBackupAction(command);
        });

    backup
        .command("restore [archive]")
        .description("Restore an archive — mongorestore for mongodump archives, stop/extract/start for a Percona .tar hot backup (--latest: the newest one)")
        .option("--config <path>", "path to the JSON config file")
        .option("--latest", "restore the newest archive in the backup directory (no archive name needed)")
        .option("--no-drop", "keep existing documents instead of dropping each collection first (--drop is the default)")
        .option("--ns-include <pattern>", "restore only <db>.<collection> (repeatable)", (value: string, all: string[] = []) => [...all, value])
        .option("--ns-exclude <pattern>", "skip <db>.<collection> (repeatable)", (value: string, all: string[] = []) => [...all, value])
        .option("--dry-run", "validate the archive and list what would be restored, write nothing")
        .option("--yes", "do not ask for confirmation")
        .action(
            async (
                archive: string | undefined,
                options: { latest?: boolean; drop?: boolean; nsInclude?: string[]; nsExclude?: string[]; dryRun?: boolean; yes?: boolean },
                command: Command,
            ) => {
                const { config } = await readConfig(configOptionOf(command));
                if (!archive && !options.latest) {
                    throw new MdbError(
                        "give an archive name (mdb backup restore mdb-….archive.gz) or --latest for the newest one",
                        "RESTORE_ARCHIVE_REQUIRED",
                    );
                }
                let target = archive;
                if (options.latest) {
                    const [newest] = await listBackups(config);
                    if (!newest) {
                        throw new MdbError(`no archive in ${config.backup.directory} — run \`mdb backup\` first`, "BACKUP_ARCHIVE_NOT_FOUND");
                    }
                    target = newest.name;
                    console.log(`latest archive: ${newest.name}  (${formatBytes(newest.bytes)}, ${newest.modified.toISOString()})`);
                }
                const file = resolveArchivePath(config, target!);
                if (!(await Bun.file(file).exists())) {
                    throw new MdbError(`Archive not found: ${file} — run \`mdb backup list\` to see the archives`, "BACKUP_ARCHIVE_NOT_FOUND");
                }

                const hot = isHotArchive(file);
                const drop = options.drop !== false;
                if (!options.yes && !options.dryRun) {
                    const effect = hot
                        ? `Hot backup: ${config.service.name} will be STOPPED, the data directory (${config.mongod.dbPath}) cleaned, the archive extracted, then the service restarted.`
                        : drop
                          ? "Existing collections present in the archive will be DROPPED, then restored from the archive."
                          : "Documents from the archive will be re-inserted into existing collections (no --drop).";
                    if (!(await confirm(`Restore ${file} into ${config.mongod.bindIp}:${config.mongod.port}? ${effect}`))) {
                        console.log("Aborted.");
                        return;
                    }
                }

                const result = await restoreBackup(config, file, {
                    drop,
                    nsInclude: options.nsInclude ?? [],
                    nsExclude: options.nsExclude ?? [],
                    dryRun: options.dryRun === true,
                    journalPath: config.state.path || undefined,
                });
                console.log(
                    result.dryRun
                        ? `✓ dry run — ${file} would be restored (nothing written)`
                        : `✓ restored ${file}`,
                );
            },
        );

    backup
        .command("send [archive]")
        .description("Send an archive to every destination of backup.destination — SFTP or S3 — [archive] or --latest")
        .option("--config <path>", "path to the JSON config file")
        .option("--latest", "send the newest archive of the backup directory")
        .option("--dry-run", "print the destination, send nothing")
        .action(async (archive: string | undefined, options: { latest?: boolean; dryRun?: boolean }, command: Command) => {
            const { config } = await readConfig(configOptionOf(command));
            if (!destinationEnabled(config)) {
                throw new MdbError(
                    "backup.destination is empty — add a destination first (mdb config set backup.destination.0.type sftp, or s3)",
                    "DESTINATION_INVALID",
                );
            }
            if (!archive && !options.latest) {
                throw new MdbError(
                    "give an archive name (mdb backup send mdb-….archive.gz) or --latest for the newest one",
                    "RESTORE_ARCHIVE_REQUIRED",
                );
            }
            let target = archive;
            if (options.latest) {
                const [newest] = await listBackups(config);
                if (!newest) {
                    throw new MdbError(`no archive in ${config.backup.directory} — run \`mdb backup\` first`, "BACKUP_ARCHIVE_NOT_FOUND");
                }
                target = newest.name;
            }
            const file = resolveArchivePath(config, target!);
            if (!(await Bun.file(file).exists())) {
                throw new MdbError(`Archive not found: ${file} — run \`mdb backup list\` to see the archives`, "BACKUP_ARCHIVE_NOT_FOUND");
            }
            const targets = destinationTargets(config);
            console.log(`send → ${targets.join(", ")}`);
            const summary = await sendArchive(config, file, { dryRun: options.dryRun === true });
            for (const r of summary.sent) {
                console.log(
                    options.dryRun
                        ? `✓ dry run — ${file} would be sent to ${r.target} (nothing sent)`
                        : `✓ sent ${file} → ${r.target} (${formatBytes(r.bytes)})`,
                );
            }
            for (const f of summary.failed) {
                console.log(`✗ [${f.index}] ${f.message}`);
            }
            if (summary.failed.length) process.exitCode = 1;
        });

    backup
        .command("list")
        .description("List the archives in the backup directory (newest first)")
        .option("--config <path>", "path to the JSON config file")
        .option("--json", "print {directory, keep, archives:[{name, bytes, modified}]} as JSON")
        .action(async (options: { json?: boolean }, command: Command) => {
            const { config } = await readConfig(configOptionOf(command));
            const entries = await listBackups(config);
            if (options.json) {
                console.log(
                    JSON.stringify(
                        {
                            directory: config.backup.directory,
                            keep: config.backup.keep,
                            archives: entries.map((e) => ({ name: e.name, bytes: e.bytes, modified: e.modified.toISOString() })),
                        },
                        null,
                        2,
                    ),
                );
                return;
            }
            if (!entries.length) {
                console.log(`no archives in ${config.backup.directory}`);
                return;
            }
            console.log(`${config.backup.directory} — ${entries.length} archive(s), keep = ${config.backup.keep}`);
            for (const entry of entries) {
                console.log(`  ${entry.name}  ${formatBytes(entry.bytes)}  ${entry.modified.toISOString()}`);
            }
        });

    backup
        .command("history")
        .description("Show the backup journal (DuckDB): every run, its result, size and duration")
        .option("--config <path>", "path to the JSON config file")
        .option("--limit <n>", "how many recent runs to print (default 20)")
        .option("--json", "print {journal, summary, runs} as JSON")
        .action(async (options: { limit?: string; json?: boolean }, command: Command) => {
            const { config } = await readConfig(configOptionOf(command));
            const limit = options.limit === undefined ? 20 : Number(options.limit);
            if (!Number.isInteger(limit) || limit < 1) {
                throw new MdbError(`--limit must be a positive integer (got '${options.limit}')`, "CONFIG_INVALID");
            }
            const journal = config.state.path || journalPath();
            const runs = await listBackupRuns({ limit, path: config.state.path || undefined });
            const summary = await backupSummary({ path: config.state.path || undefined });
            if (options.json) {
                console.log(JSON.stringify({ journal, summary, runs }, null, 2));
                return;
            }
            console.log(`${journal} — ${summary.runs} run(s): ${summary.ok} ok, ${summary.failed} failed, ${formatBytes(summary.bytes)} total`);
            if (summary.lastOk) console.log(`last success: ${summary.lastOk.finishedAt}`);
            if (summary.lastError) console.log(`last error:   ${summary.lastError.finishedAt} — ${summary.lastError.error ?? ""}`);
            if (!runs.length) return;
            console.log("");
            for (const run of runs) {
                const when = run.startedAt.replace("T", " ").replace(/\.\d+Z$/, "Z");
                const outcome = run.status === "success" ? "ok  " : "FAIL";
                const detail =
                    run.status === "success"
                        ? `${formatBytes(run.bytes ?? 0)}  ${run.archive ?? ""}`
                        : `${run.error ?? "error"}`;
                const extra = run.pruned ? `  (-${run.pruned} pruned)` : "";
                console.log(`  ${when}  ${outcome}  ${String(run.durationMs).padStart(6)} ms  ${detail}${extra}`);
            }

            const restores = await listRestoreRuns({ limit, path: config.state.path || undefined });
            if (restores.length) {
                console.log(`\nrestores (${restores.length}):`);
                for (const run of restores) {
                    const when = run.startedAt.replace("T", " ").replace(/\.\d+Z$/, "Z");
                    const outcome = run.status === "success" ? "ok  " : "FAIL";
                    const detail = run.status === "success" ? run.archive : `${run.error ?? "error"}`;
                    console.log(`  ${when}  ${outcome}  ${String(run.durationMs).padStart(6)} ms  ${detail}`);
                }
            }
        });

    backup
        .command("install")
        .description("Write the systemd service + timer for the backup schedule and enable the timer")
        .option("--config <path>", "path to the JSON config file")
        .option("--dry-run", "print the plan, change nothing")
        .action(async (options: { dryRun?: boolean }, command: Command) => {
            const { config, path: configFile } = await readConfig(configOptionOf(command));
            if (!config.backup.enabled) {
                throw new MdbError("backup.enabled is false — set backup.enabled = true first (mdb config set backup.enabled true)", "BACKUP_DISABLED");
            }
            const plan = backupInstallSteps(config, backupExecFor(configFile));
            if (options.dryRun) {
                console.log(formatPlan(plan));
                return;
            }
            console.log(`Backup: ${parseBackupSchedule(config.backup.schedule, config.backup.time).label} → ${config.backup.directory} (keep ${config.backup.keep})`);
            // the timer runs as root, without the user's keyring: a keychain-only password would fail silently
            if (config.auth.enabled && !config.backup.password && (await getSecret("backup.password") || await getSecret("auth.password"))) {
                console.log(
                    "  note: the password is in the OS secret store — the root timer cannot read your keyring. Put MDB_BACKUP_PASSWORD in /etc/mdb/backup.env.",
                );
            }
            if (destinationEnabled(config)) {
                for (const [i, dest] of config.backup.destination.entries()) {
                    console.log(`  destination[${i}]: ${destinationTarget(config, i)}`);
                    if (dest.type === "sftp" && dest.password && !dest.identityFile) {
                        console.log(`  note: destination[${i}] uses a password — the root timer cannot read your keyring; put MDB_DESTINATION_PASSWORD in /etc/mdb/backup.env.`);
                    }
                    if (dest.type === "s3" && !dest.secretAccessKey) {
                        console.log(`  note: destination[${i}] has no secretAccessKey — the root timer cannot read your keyring; put MDB_S3_SECRET_ACCESS_KEY in /etc/mdb/backup.env.`);
                    }
                }
            }
            await runPlan(plan);
            console.log(`\n✓ backup timer enabled — ${config.backup.keep} archive(s) kept in ${config.backup.directory}`);
        });

    backup
        .command("uninstall")
        .description("Disable the backup timer and remove its units (archives are kept)")
        .option("--config <path>", "path to the JSON config file")
        .option("--dry-run", "print the plan, change nothing")
        .option("--yes", "do not ask for confirmation")
        .action(async (options: { dryRun?: boolean; yes?: boolean }, command: Command) => {
            const { config } = await readConfig(configOptionOf(command));
            const plan = backupUninstallSteps();
            if (options.dryRun) {
                console.log(formatPlan(plan));
                return;
            }
            if (!options.yes && !(await confirm(`Disable the backup timer? The archives in ${config.backup.directory} are kept.`))) {
                console.log("Aborted.");
                return;
            }
            await runPlan(plan);
            console.log("\n✓ backup timer removed (archives kept)");
        });

    // ── secret (OS secret store — Bun.secrets) ───────────────────────────
    const secret = program
        .command("secret")
        .description("Store credentials in the OS secret store (Bun.secrets: Keychain, libsecret) — backup.password, auth.password")
        .action(async (_options: unknown, command: Command) => {
            const entries = await listSecrets();
            console.log("OS secret store (service mdb):");
            for (const entry of entries) console.log(`  ${entry.name}  ${entry.stored ? "stored" : "—"}`);
        });

    secret
        .command("set <name> <value>")
        .description(`Store a credential — ${SECRET_NAMES.join(", ")}`)
        .action(async (name: string, value: string) => {
            await setSecret(name, value);
            console.log(`✓ ${name} stored in the OS secret store (service mdb)`);
        });

    secret
        .command("get <name>")
        .description("Show whether a credential is stored (the value stays masked)")
        .action(async (name: string) => {
            const value = await getSecret(name);
            console.log(value === null ? `${name} — not stored` : `${name} — stored (${value.length} chars, masked)`);
        });

    secret
        .command("delete <name>")
        .description("Remove a credential from the OS secret store")
        .action(async (name: string) => {
            const removed = await deleteSecret(name);
            console.log(removed ? `✓ ${name} removed` : `${name} — not stored`);
        });

    // ── keyfile (replica set shared secret) ───────────────────────────────
    /** The keyfile path: `--path`, else `replicaSet.keyFile` from the config. */
    const keyfilePath = (override: string | undefined, configured: string): string => {
        const raw = override?.trim() || configured;
        if (!raw) {
            throw new MdbError(
                "No keyfile path — set replicaSet.keyFile (mdb config set replicaSet.keyFile /etc/mongodb/keyfile) or pass --path <file>",
                "REPLICA_KEY_REQUIRED",
            );
        }
        return assertKeyfilePath(raw);
    };

    const keyfileStatus = async (path: string): Promise<void> => {
        const state = await keyfileState(path);
        if (!state.exists) {
            console.log(`${path} — not found (run: mdb keyfile generate)`);
        } else if (!state.readable) {
            console.log(`${path} — exists (not readable by this user — 0400, owned by mongodb:mongodb)`);
        } else {
            console.log(`${path} — ${state.bytes} bytes, mode ${state.mode}`);
        }
    };

    const keyfile = program
        .command("keyfile")
        .description("Replica set keyfile: generate the shared secret (base64 756 bytes), show its state")
        .option("--config <path>", "path to the JSON config file")
        .option("--path <file>", "keyfile path (default: replicaSet.keyFile from the config)")
        .action(async (options: { path?: string }, command: Command) => {
            const { config } = await readConfig(configOptionOf(command));
            await keyfileStatus(keyfilePath(options.path, config.replicaSet.keyFile));
        });

    keyfile
        .command("generate")
        .description("Generate a replica set keyfile (756 random bytes, base64, chmod 400, owned by mongodb)")
        .option("--config <path>", "path to the JSON config file")
        .option("--path <file>", "keyfile path (default: replicaSet.keyFile from the config)")
        .option("--force", "overwrite an existing keyfile (breaks the members that share the old key)")
        .option("--dry-run", "print what would be written, change nothing")
        .action(async (options: { path?: string; force?: boolean; dryRun?: boolean }, command: Command) => {
            const { config } = await readConfig(configOptionOf(command));
            const path = keyfilePath(options.path, config.replicaSet.keyFile);
            const state = await keyfileState(path);
            if (state.exists && state.readable && !options.force) {
                throw new MdbError(
                    `${path} already exists — every replica set member must share the same keyfile; use --force to overwrite it`,
                    "KEYFILE_EXISTS",
                );
            }

            if (options.dryRun) {
                const command = keyfileSudoCommand(path, `<${KEYFILE_BYTES} random bytes, base64>`, options.force === true);
                console.log(`would write ${path} — ${KEYFILE_BYTES} random bytes → base64, chmod 400, chown mongodb:mongodb`);
                console.log(command);
                return;
            }

            const result = await writeKeyfile(path, {
                force: options.force === true,
                sudo: (command) => runShell(command),
            });
            console.log(`✓ keyfile written: ${result.path} — ${result.chars} chars (base64 of ${KEYFILE_BYTES} bytes, mode 400)`);
            if (result.mode === "sudo") console.log("  owned by mongodb:mongodb");
            console.log("  every replica set member must share the same keyfile — copy it to the other members");
        });

    keyfile
        .command("show")
        .description("Show the keyfile state — path, size, permissions (the content stays hidden)")
        .option("--config <path>", "path to the JSON config file")
        .option("--path <file>", "keyfile path (default: replicaSet.keyFile from the config)")
        .action(async (options: { path?: string }, command: Command) => {
            const { config } = await readConfig(configOptionOf(command));
            await keyfileStatus(keyfilePath(options.path, config.replicaSet.keyFile));
        });

    // ── encryption (Percona data-at-rest key file) ────────────────────────
    /** The encryption key path: `--path`, else `encryption.keyFile` from the config. */
    const encryptionKeyPath = (override: string | undefined, configured: string): string => {
        const raw = override?.trim() || configured.trim();
        if (!raw) {
            throw new MdbError(
                "No encryption key path — set encryption.keyFile (mdb config set encryption.keyFile /etc/mongod-keyfile) or pass --path <file>",
                "ENCRYPTION_KEYFILE_REQUIRED",
            );
        }
        return assertKeyfilePath(raw);
    };

    const encryptionKeyStatus = async (path: string): Promise<void> => {
        const state = await keyfileState(path);
        if (!state.exists) {
            console.log(`${path} — not found (run: mdb encryption generate)`);
        } else if (!state.readable) {
            console.log(`${path} — exists (not readable by this user — 0600, owned by mongodb:mongodb)`);
        } else {
            console.log(`${path} — ${state.bytes} bytes, mode ${state.mode}`);
        }
    };

    const encryption = program
        .command("encryption")
        .description("Percona data-at-rest encryption: the local key file (encryption.keyFile) — show its state, generate it")
        .option("--config <path>", "path to the JSON config file")
        .option("--path <file>", "key file path (default: encryption.keyFile from the config)")
        .action(async (options: { path?: string }, command: Command) => {
            const { config } = await readConfig(configOptionOf(command));
            await encryptionKeyStatus(encryptionKeyPath(options.path, config.encryption.keyFile));
        });

    encryption
        .command("generate")
        .description("Generate the data-at-rest encryption key file (32 random bytes → base64, chmod 600, owned by mongodb)")
        .option("--config <path>", "path to the JSON config file")
        .option("--path <file>", "key file path (default: encryption.keyFile from the config)")
        .option("--force", "overwrite an existing key (the data encrypted with the old key becomes unreadable)")
        .option("--dry-run", "print what would be written, change nothing")
        .action(async (options: { path?: string; force?: boolean; dryRun?: boolean }, command: Command) => {
            const { config } = await readConfig(configOptionOf(command));
            if (config.install.edition !== "percona") {
                throw new MdbError(
                    "the encryption key file is for Percona Server for MongoDB — set install.edition = \"percona\" (MongoDB Community Edition has no data-at-rest encryption)",
                    "ENCRYPTION_EDITION",
                );
            }
            const path = encryptionKeyPath(options.path, config.encryption.keyFile);
            const state = await keyfileState(path);
            if (state.exists && state.readable && !options.force) {
                throw new MdbError(
                    `${path} already exists — use --force to overwrite the encryption key (the data encrypted with the old key becomes unreadable)`,
                    "ENCRYPTION_KEY_EXISTS",
                );
            }
            if (config.encryption.type !== "keyfile") {
                console.log(`  note: encryption.type is '${config.encryption.type}' — the key file is used by type 'keyfile' only`);
            }
            if (!config.encryption.enabled) {
                console.log("  note: encryption.enabled is false — the key is not used yet (mdb config set encryption.enabled true)");
            }

            if (options.dryRun) {
                const command = keyfileSudoCommand(path, `<${ENCRYPTION_KEY_BYTES} random bytes, base64>`, options.force === true, {
                    kind: "encryption",
                });
                console.log(`would write ${path} — ${ENCRYPTION_KEY_BYTES} random bytes → base64, chmod 600, chown mongodb:mongodb`);
                console.log(command);
                return;
            }

            const result = await writeEncryptionKey(path, {
                force: options.force === true,
                sudo: (command) => runShell(command),
            });
            console.log(
                `✓ encryption key written: ${result.path} — ${result.chars} chars (base64 of ${ENCRYPTION_KEY_BYTES} bytes, mode 600)`,
            );
            if (result.mode === "sudo") console.log("  owned by mongodb:mongodb");
            console.log("  keep a copy off this server — without that key the encrypted data cannot be read");
        });

    encryption
        .command("show")
        .description("Show the encryption key state — path, size, permissions (the content stays hidden)")
        .option("--config <path>", "path to the JSON config file")
        .option("--path <file>", "key file path (default: encryption.keyFile from the config)")
        .action(async (options: { path?: string }, command: Command) => {
            const { config } = await readConfig(configOptionOf(command));
            await encryptionKeyStatus(encryptionKeyPath(options.path, config.encryption.keyFile));
        });

    // ── tls (certificates — a local CA + server.pem, from the config) ─────
    const tls = program
        .command("tls")
        .description("TLS certificates: generate a local CA, a server certificate (server.pem) and optionally a client certificate")
        .option("--config <path>", "path to the JSON config file");

    tls.command("generate")
        .description(
            "Generate the TLS certificates — one command: directory, hosts, CN and days come from the config " +
                "(tls.dir, mongod.bindIp, hostname, tls.days); --host/--cn/--days/--client are the advanced form",
        )
        .option("--config <path>", "path to the JSON config file")
        .option("--dir <dir>", "certificate directory (default: tls.dir, /etc/ssl/mongodb)")
        .option("--host <hosts>", "comma-separated SAN hosts (default: mongod.bindIp, 127.0.0.1, localhost, hostname, replicaSet.members)")
        .option("--cn <name>", "certificate common name (default: this hostname)")
        .option("--days <n>", "validity in days (default: tls.days, 3650)")
        .option("--client", "also generate the client certificate (client.crt / client.key)")
        .option("--force", "overwrite existing certificates")
        .option("--dry-run", "print the commands, write nothing")
        .option("--no-apply", "do not fill tls.certificateKeyFile / tls.caFile / tls.mode in the config")
        .action(
            async (
                options: { dir?: string; host?: string; cn?: string; days?: string; client?: boolean; force?: boolean; dryRun?: boolean; apply?: boolean },
                command: Command,
            ) => {
                const { config, path: configFile } = await readConfig(configOptionOf(command));
                const dir = assertTlsDir(tlsDirectory(config, options.dir));
                const hosts = tlsHosts(config, options.host);
                const cn = tlsCommonName(config, options.cn);
                const days = tlsDays(config, options.days);
                const generateOptions = { dir, hosts, cn, days, client: options.client === true, force: options.force === true };
                const paths = tlsPaths(dir);

                if (options.dryRun) {
                    console.log(formatPlan(tlsGenerateSteps(generateOptions)));
                    return;
                }

                if (!generateOptions.force) {
                    let existing = false;
                    try {
                        existing = await Bun.file(paths.serverPem).exists();
                    } catch {
                        existing = false;
                    }
                    if (existing) {
                        throw new MdbError(`${paths.serverPem} already exists — use --force to regenerate it`, "TLS_EXISTS");
                    }
                }

                const script = tlsGenerateScript(generateOptions);
                const commandLine = (await tlsDirWritable(dir)) ? script : `sudo bash -c ${shellQuote(script)}`;
                const code = await runShell(commandLine);
                if (code !== 0) {
                    throw new MdbError(`certificate generation failed (exit ${code}) — ${paths.dir}`, "TLS_GENERATE_FAILED");
                }

                console.log(`✓ CA            ${paths.caCert}`);
                console.log(`✓ server cert   ${paths.serverPem}  (cert + key, CN=${cn}, ${days} days)`);
                console.log(`  SAN           ${hosts.join(", ")}`);
                if (generateOptions.client) console.log(`✓ client cert   ${paths.clientPem}  (cert + key)`);

                if (options.apply !== false) {
                    const applied: string[] = [];
                    if (!config.tls.certificateKeyFile) {
                        setConfigValue(config, "tls.certificateKeyFile", paths.serverPem);
                        applied.push(`tls.certificateKeyFile = ${paths.serverPem}`);
                    }
                    if (!config.tls.caFile) {
                        setConfigValue(config, "tls.caFile", paths.caCert);
                        applied.push(`tls.caFile = ${paths.caCert}`);
                    }
                    if (config.tls.mode === "disabled") {
                        setConfigValue(config, "tls.mode", "requireTLS");
                        applied.push("tls.mode = requireTLS");
                    }
                    if (applied.length) {
                        const target = configFile.endsWith(".toml") ? configFile.replace(/\.toml$/, ".json") : configFile;
                        const written = await writeConfig(config, target);
                        await writeSchema(written);
                        console.log(`✓ config updated — ${applied.join(", ")}`);
                    } else {
                        console.log("  the config already points at a certificate — nothing changed there");
                    }
                } else {
                    console.log("  --no-apply: the config was not touched");
                }
            },
        );

    // ── rs (replica set — status / add / remove / stepdown) ───────────────
    /** The admin password — `auth.password`, the OS secret store, then `MDB_ADMIN_PASSWORD`. */
    const adminPasswordOf = async (config: MdbConfig): Promise<string> =>
        config.auth.password || (await getSecret("auth.password")) || process.env.MDB_ADMIN_PASSWORD || "";

    /** `--host` / `--port` / `--password` of the rs commands. */
    const rsOptions = async (
        command: Command,
        config: MdbConfig,
    ): Promise<{ host?: string; port?: number; password?: string }> => {
        const opts = (command.optsWithGlobals?.() ?? {}) as { host?: string; port?: string; password?: boolean };
        const port = opts.port === undefined ? undefined : Number(opts.port);
        if (port !== undefined && (!Number.isInteger(port) || port < 1 || port > 65535)) {
            throw new MdbError(`--port must be an integer between 1 and 65535 (got '${opts.port}')`, "CONFIG_INVALID");
        }
        const host = typeof opts.host === "string" && opts.host.trim() ? opts.host.trim() : undefined;
        return { host, port, password: opts.password ? await adminPasswordOf(config) : undefined };
    };

    const showReplicaStatus = async (command: Command): Promise<void> => {
        const { config } = await readConfig(configOptionOf(command));
        assertReplicaSetEnabled(config);
        const globals = (command.optsWithGlobals?.() ?? {}) as { json?: boolean };
        const result = await execCapture(replicaStatusCommand(config, await rsOptions(command, config)));
        const status = parseReplicaStatus(result.out);
        if (!status) {
            if (globals.json) {
                console.log(JSON.stringify({ ok: false, set: config.replicaSet.name, error: result.out.trim() || `mongosh exited ${result.code}` }, null, 2));
            } else {
                console.log(result.out.trim() || `no rs.status() answer (mongosh exited ${result.code})`);
            }
            process.exitCode = 1;
            return;
        }
        if (globals.json) {
            console.log(JSON.stringify({ ok: result.code === 0, set: status.set ?? config.replicaSet.name, members: status.members }, null, 2));
            if (result.code !== 0) process.exitCode = 1;
            return;
        }
        console.log(`replica set ${status.set ?? config.replicaSet.name} — ${status.members.length} member(s)`);
        for (const member of status.members) {
            console.log(`  ${member.health === 1 ? "✓" : "✗"} ${member.name} — ${member.state}`);
        }
        if (result.code !== 0) process.exitCode = 1;
    };

    const rs = program
        .command("rs")
        .description("Replica set via mongosh: status (default), add <member>, remove <member>, stepdown")
        .option("--config <path>", "path to the JSON config file")
        .option("--host <host>", "member to run the command on (default: this host)")
        .option("--port <port>", "port of that member (default: mongod.port)")
        .option("--password", "pass the configured admin password (default: $MDB_ADMIN_PASSWORD)")
        .option("--json", "print the status as JSON (with rs / rs status)")
        .action(async (_options: unknown, command: Command) => {
            await showReplicaStatus(command);
        });

    rs.command("status")
        .description("rs.status() — the set name, the members and their state (PRIMARY / SECONDARY)")
        .option("--config <path>", "path to the JSON config file")
        .option("--host <host>", "member to run the command on (default: this host)")
        .option("--port <port>", "port of that member (default: mongod.port)")
        .option("--password", "pass the configured admin password (default: $MDB_ADMIN_PASSWORD)")
        .option("--json", "print {ok, set, members} as JSON")
        .action(async (_options: unknown, command: Command) => {
            await showReplicaStatus(command);
        });

    rs.command("add <member>")
        .description("rs.add('host:port') — add a member to the replica set (use --force for a node that already has data)")
        .option("--config <path>", "path to the JSON config file")
        .option("--host <host>", "member to run the command on (default: this host)")
        .option("--port <port>", "port of that member (default: mongod.port)")
        .option("--password", "pass the configured admin password (default: $MDB_ADMIN_PASSWORD)")
        .option("--force", "reconfig with force (a node that already has data)")
        .action(async (member: string, options: { force?: boolean }, command: Command) => {
            const { config } = await readConfig(configOptionOf(command));
            assertReplicaSetEnabled(config);
            const target = assertReplicaMember(member);
            const code = await runShell(
                replicaAddCommand(config, target, { ...(await rsOptions(command, config)), force: options.force === true }),
            );
            process.exitCode = code;
        });

    rs.command("remove <member>")
        .description("rs.remove('host:port') — remove a member (refuses the last one)")
        .option("--config <path>", "path to the JSON config file")
        .option("--host <host>", "member to run the command on (default: this host)")
        .option("--port <port>", "port of that member (default: mongod.port)")
        .option("--password", "pass the configured admin password (default: $MDB_ADMIN_PASSWORD)")
        .action(async (member: string, _options: unknown, command: Command) => {
            const { config } = await readConfig(configOptionOf(command));
            assertReplicaSetEnabled(config);
            const target = assertReplicaMember(member);
            assertRemovableMember(config, target);
            const code = await runShell(replicaRemoveCommand(config, target, await rsOptions(command, config)));
            process.exitCode = code;
        });

    rs.command("stepdown")
        .description("rs.stepDown() — hand the PRIMARY role to another member (before an upgrade)")
        .option("--config <path>", "path to the JSON config file")
        .option("--host <host>", "member to run the command on (default: this host)")
        .option("--port <port>", "port of that member (default: mongod.port)")
        .option("--password", "pass the configured admin password (default: $MDB_ADMIN_PASSWORD)")
        .option("--seconds <n>", "how long the member stays a SECONDARY (rs.stepDown(n))")
        .action(async (options: { seconds?: string }, command: Command) => {
            const { config } = await readConfig(configOptionOf(command));
            assertReplicaSetEnabled(config);
            const seconds = options.seconds === undefined ? undefined : Number(options.seconds);
            if (seconds !== undefined && (!Number.isInteger(seconds) || seconds < 1)) {
                throw new MdbError(`--seconds must be a positive integer (got '${options.seconds}')`, "CONFIG_INVALID");
            }
            const code = await runShell(replicaStepdownCommand(config, { ...(await rsOptions(command, config)), seconds }));
            process.exitCode = code;
        });

    // ── user (add / list / drop / grant) ──────────────────────────────────
    /** `--host` / `--port` of the user commands. */
    const connOptions = (command: Command): { host?: string; port?: number } => {
        const opts = (command.optsWithGlobals?.() ?? {}) as { host?: string; port?: string };
        const port = opts.port === undefined ? undefined : Number(opts.port);
        if (port !== undefined && (!Number.isInteger(port) || port < 1 || port > 65535)) {
            throw new MdbError(`--port must be an integer between 1 and 65535 (got '${opts.port}')`, "CONFIG_INVALID");
        }
        const host = typeof opts.host === "string" && opts.host.trim() ? opts.host.trim() : undefined;
        return { host, port };
    };

    const user = program
        .command("user")
        .description("MongoDB users: add <name>, list, drop <name>, grant <name> (mongosh on this host)")
        .option("--config <path>", "path to the JSON config file")
        .option("--host <host>", "mongosh target host (default: this host)")
        .option("--port <port>", "mongosh target port (default: mongod.port)");

    user.command("add <name>")
        .description("createUser — a user in --db with the given --role(s) (random password when --password is omitted)")
        .option("--config <path>", "path to the JSON config file")
        .option("--db <db>", "database of the user (default: auth.db)")
        .option("--role <role>", "role — readWrite, or readWrite@appdb (repeatable)", (value: string, all: string[] = []) => [...all, value])
        .option("--password <password>", "password (default: generated, printed once)")
        .option("--host <host>", "mongosh target host (default: this host)")
        .option("--port <port>", "mongosh target port (default: mongod.port)")
        .action(async (name: string, options: { db?: string; role?: string[]; password?: string }, command: Command) => {
            const { config } = await readConfig(configOptionOf(command));
            const user = assertUserName(name);
            const db = assertDatabaseName(options.db ?? config.auth.db);
            const roles = parseUserRoles(options.role ?? [], db);
            const password = options.password ?? generateUserPassword();
            const code = await runShell(
                createUserCommand(
                    config,
                    { name: user, db, roles, password },
                    { ...connOptions(command), password: await adminPasswordOf(config) },
                ),
            );
            process.exitCode = code;
            if (code !== 0) return;
            console.log(`✓ user '${user}' created in ${db} — roles: ${roles.map((r) => `${r.role}@${r.db}`).join(", ")}`);
            if (!options.password) {
                console.log(`  password: ${password}   (shown once — store it now)`);
            }
        });

    user.command("list")
        .description("getUsers() on --db — name, database and roles")
        .option("--config <path>", "path to the JSON config file")
        .option("--db <db>", "database to list (default: auth.db)")
        .option("--host <host>", "mongosh target host (default: this host)")
        .option("--port <port>", "mongosh target port (default: mongod.port)")
        .option("--json", "print [{user, db, roles}] as JSON")
        .action(async (options: { db?: string; json?: boolean }, command: Command) => {
            const { config } = await readConfig(configOptionOf(command));
            const db = assertDatabaseName(options.db ?? config.auth.db);
            const result = await execCapture(
                listUsersCommand(config, { db, ...connOptions(command), password: await adminPasswordOf(config) }),
            );
            const rows = parseUserList(result.out);
            if (!rows) {
                if (options.json) {
                    console.log(JSON.stringify({ ok: false, db, error: result.out.trim() || `mongosh exited ${result.code}` }, null, 2));
                } else {
                    console.log(result.out.trim() || `no getUsers() answer (mongosh exited ${result.code})`);
                }
                process.exitCode = 1;
                return;
            }
            if (options.json) {
                console.log(JSON.stringify({ ok: true, db, users: rows }, null, 2));
                return;
            }
            if (!rows.length) {
                console.log(`no users in ${db}`);
                return;
            }
            for (const row of rows) {
                console.log(`  ${row.user}  [${row.db}]${row.roles.length ? `  ${row.roles.join(", ")}` : ""}`);
            }
        });

    user.command("drop <name>")
        .description("dropUser — refuses the admin user configured in [auth]")
        .option("--config <path>", "path to the JSON config file")
        .option("--db <db>", "database of the user (default: auth.db)")
        .option("--host <host>", "mongosh target host (default: this host)")
        .option("--port <port>", "mongosh target port (default: mongod.port)")
        .option("--yes", "do not ask for confirmation")
        .action(async (name: string, options: { db?: string; yes?: boolean }, command: Command) => {
            const { config } = await readConfig(configOptionOf(command));
            const user = assertUserName(name);
            assertNotAdminUser(config, user);
            const db = assertDatabaseName(options.db ?? config.auth.db);
            if (!options.yes && !(await confirm(`Drop user '${user}' from ${db}?`))) {
                console.log("Aborted.");
                return;
            }
            const code = await runShell(
                dropUserCommand(config, user, { db, ...connOptions(command), password: await adminPasswordOf(config) }),
            );
            process.exitCode = code;
        });

    user.command("grant <name>")
        .description("grantRolesToUser — add --role(s) to an existing user")
        .option("--config <path>", "path to the JSON config file")
        .option("--db <db>", "database of the user (default: auth.db)")
        .option("--role <role>", "role — readWrite, or readWrite@appdb (repeatable)", (value: string, all: string[] = []) => [...all, value])
        .option("--host <host>", "mongosh target host (default: this host)")
        .option("--port <port>", "mongosh target port (default: mongod.port)")
        .action(async (name: string, options: { db?: string; role?: string[] }, command: Command) => {
            const { config } = await readConfig(configOptionOf(command));
            const user = assertUserName(name);
            const db = assertDatabaseName(options.db ?? config.auth.db);
            const roles: UserRole[] = parseUserRoles(options.role ?? [], db);
            const code = await runShell(
                grantRolesCommand(config, user, roles, { db, ...connOptions(command), password: await adminPasswordOf(config) }),
            );
            process.exitCode = code;
            if (code === 0) {
                console.log(`✓ granted ${roles.map((r) => `${r.role}@${r.db}`).join(", ")} to '${user}'`);
            }
        });

    // ── deploy (ssh — several servers from this config) ───────────────────
    program
        .command("deploy")
        .description("Deploy this config to several servers over ssh: upload the JSON config, the keyfile, then run `mdb install` remotely")
        .option("--config <path>", "path to the JSON config file")
        .option("--host <host>", "deploy only this host (repeatable)", (value: string, all: string[] = []) => [...all, value])
        .option("--parallel", "run the hosts concurrently")
        .option("--no-bootstrap", "do not install bun + the mdb package on the hosts (they must already have mdb)")
        .option("--dry-run", "print the ssh commands, run nothing")
        .option("--yes", "do not ask for confirmation")
        .action(
            async (
                options: { host?: string[]; parallel?: boolean; bootstrap?: boolean; dryRun?: boolean; yes?: boolean },
                command: Command,
            ) => {
                const { config, path: configFile } = await readConfig(configOptionOf(command));
                const hosts = deployHosts(config, options.host);
                // `--no-bootstrap` on the command line wins; otherwise the config decides (default true)
                const bootstrap =
                    command.getOptionValueSource("bootstrap") === "cli" ? options.bootstrap !== false : config.deploy.bootstrap;
                const plan = deployPlan(config, { configPath: configFile, hosts, bootstrap });

                console.log(`deploy to ${hosts.length} host(s) — config ${configFile}`);
                for (const host of hosts) console.log(`  · ${host.target}:${host.port}`);

                if (options.dryRun) {
                    console.log("");
                    console.log(formatPlan(flattenDeployPlan(plan)));
                    return;
                }

                if (options.parallel && config.replicaSet.name) {
                    console.log(
                        "  note: a replica set is initiated on the first host — deploy sequentially (no --parallel) for the bootstrap to complete first",
                    );
                }

                if (!options.yes && !(await confirm(`Deploy to ${hosts.length} server(s) over ssh?`))) {
                    console.log("Aborted.");
                    return;
                }

                const result = await runDeploy(config, {
                    configPath: configFile,
                    hosts,
                    parallel: options.parallel,
                    bootstrap,
                });
                console.log("");
                for (const r of result.results) {
                    console.log(r.ok ? `✓ ${r.host.target}` : `✗ ${r.host.target} — ${r.error}`);
                }
                if (!result.ok) process.exitCode = 1;
            },
        );

    // ── logs ──────────────────────────────────────────────────────────────
    program
        .command("logs")
        .description("Show the mongod log (tail of mongod.log) — or the systemd journal with --journal")
        .option("--config <path>", "path to the JSON config file")
        .option("--lines <n>", `how many lines to print (default ${DEFAULT_LOG_LINES})`)
        .option("--follow", "follow the log (-f)")
        .option("--journal", "read journalctl -u <service> instead of the log file")
        .option("--since <when>", "only entries since <when> (journald, requires --journal) — e.g. 1h, '2026-12-24 10:00'")
        .option("--grep <pattern>", "only the lines matching this extended regex (grep -E)")
        .action(
            async (
                options: { lines?: string; follow?: boolean; journal?: boolean; since?: string; grep?: string },
                command: Command,
            ) => {
                const { config } = await readConfig(configOptionOf(command));
                const lines = options.lines === undefined ? undefined : Number(options.lines);
                if (lines !== undefined && (!Number.isInteger(lines) || lines < 1)) {
                    throw new MdbError(`--lines must be a positive integer (got '${options.lines}')`, "CONFIG_INVALID");
                }
                const code = await runShell(
                    logsCommand(config, {
                        lines,
                        follow: options.follow,
                        journal: options.journal,
                        since: options.since,
                        grep: options.grep,
                    }),
                );
                process.exitCode = code;
            },
        );

    // ── shell ─────────────────────────────────────────────────────────────
    program
        .command("shell")
        .description("Open a mongosh on this server — credentials from [auth], password prompted by mongosh")
        .option("--config <path>", "path to the JSON config file")
        .option("--eval <js>", "run one command and exit")
        .option("--username <user>", "connect as this user (default: auth.username when auth is enabled)")
        .option("--auth-db <db>", "authentication database (default: auth.db)")
        .option("--password", "pass the configured password instead of prompting for it")
        .action(
            async (
                options: { eval?: string; username?: string; authDb?: string; password?: boolean },
                command: Command,
            ) => {
                const { config } = await readConfig(configOptionOf(command));
                let password: string | undefined;
                if (options.password) {
                    password =
                        config.auth.password || (await getSecret("auth.password")) || process.env.MDB_ADMIN_PASSWORD || "";
                    if (!password) {
                        throw new MdbError(
                            "no password configured — set auth.password, `mdb secret set auth.password …`, or MDB_ADMIN_PASSWORD",
                            "SHELL_NO_PASSWORD",
                        );
                    }
                }
                const code = await runShell(
                    shellCommand(config, {
                        eval: options.eval,
                        username: options.username,
                        authDb: options.authDb,
                        password,
                    }),
                );
                process.exitCode = code;
            },
        );

    // ── doctor ────────────────────────────────────────────────────────────
    program
        .command("doctor")
        .description("Preflight checks before install: OS, systemd, apt, sudo, port, disk, data directory, mongosh")
        .option("--config <path>", "path to the JSON config file")
        .option("--json", "print {ok, checks:[{id, title, status, detail}]} as JSON")
        .action(async (options: { json?: boolean }, command: Command) => {
            const { config } = await readConfig(configOptionOf(command));
            const results = await runDoctor(config);
            if (options.json) {
                console.log(JSON.stringify({ ok: doctorOk(results), checks: results }, null, 2));
                if (!doctorOk(results)) process.exitCode = 1;
                return;
            }
            for (const result of results) {
                const mark = result.status === "ok" ? "✓" : result.status === "warn" ? "!" : "✗";
                console.log(`  ${mark} ${result.title} — ${result.detail}`);
            }
            const failed = results.filter((r) => r.status === "fail").length;
            const warned = results.filter((r) => r.status === "warn").length;
            console.log("");
            console.log(
                doctorOk(results)
                    ? `doctor: ${results.length} checks — ${warned} warning(s), no failure`
                    : `doctor: ${failed} failure(s), ${warned} warning(s)`,
            );
            if (!doctorOk(results)) process.exitCode = 1;
        });

    // ── completion (bash / zsh / fish) ────────────────────────────────────
    program
        .command("completion <shell>")
        .description("Print a shell completion script — eval \"$(mdb completion bash)\" / bash | zsh | fish")
        .action((shell: string) => {
            const sh = parseCompletionShell(shell);
            const tree = program.commands.map((c) => ({
                name: c.name(),
                subcommands: c.commands.map((sub) => sub.name()).filter((name) => name !== "help"),
            }));
            process.stdout.write(completionScript(sh, tree));
        });

    return program;
}
