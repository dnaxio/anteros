import { mkdir, readdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { MdbError } from "./errors";
import { shellQuote, tolerateExistingUser } from "./mongodConf";
import { recordBackupRun } from "./journal";
import { resolveBackupEnv } from "./secrets";
import { sendArchive, destinationEnabled, type SendOptions } from "./destination";
import { assertPsmdbEdition } from "./psmdb";
import type { MdbConfig } from "./config";
import type { PlanStep } from "./install";

/**
 * Archive backups — `mongodump --archive` on a systemd timer, with retention.
 *
 *   [backup]
 *   enabled = false
 *   schedule = "weekly:sun"   # daily | weekly:<day> | monthly:first | monthly:last
 *   time = "03:00"
 *   directory = "/var/backups/mdb"
 *   keep = 5
 *   compress = true
 *
 * The schedule is expressed as a **systemd OnCalendar** expression:
 * `weekly:sun` → `Sun *-*-* 03:00:00`, `monthly:last` → `*-*-~01 03:00:00`
 * (`~01` is systemd's "last day of the month").
 *
 * One archive = one `.archive` (or `.archive.gz`) file in `directory`, named
 * `mdb-YYYY-MM-DD_HH-MM-SS.archive.gz` — sortable, so "the newest N" is "the
 * N lexicographically largest". After a successful dump the archives past
 * `keep` are deleted (`selectExpiredArchives`).
 */

/** systemd weekday names, keyed by every spelling a schedule may use. */
const WEEKDAYS: Record<string, string> = {
    sun: "Sun", sunday: "Sun",
    mon: "Mon", monday: "Mon",
    tue: "Tue", tuesday: "Tue",
    wed: "Wed", wednesday: "Wed",
    thu: "Thu", thursday: "Thu",
    fri: "Fri", friday: "Fri",
    sat: "Sat", saturday: "Sat",
};
const WEEKDAY_LABELS: Record<string, string> = {
    Sun: "Sunday", Mon: "Monday", Tue: "Tuesday", Wed: "Wednesday",
    Thu: "Thursday", Fri: "Friday", Sat: "Saturday",
};

export type BackupScheduleKind = "daily" | "weekly" | "monthly-first" | "monthly-last";

export type BackupSchedule = {
    /** The canonical spelling written back to the config (`weekly:sun`, `monthly:last`…). */
    canonical: string;
    kind: BackupScheduleKind;
    /** systemd weekday name (`Sun`…), weekly only. */
    weekday?: string;
    /** `HH:MM` (24h). */
    time: string;
    /** Human description — `every Sunday at 03:00`. */
    label: string;
    /** systemd `OnCalendar=` value. */
    onCalendar: string;
};

/** `03:00` — a `HH:MM` (24-hour) time; `3:05` is accepted and normalised. */
export function parseBackupTime(raw: string): string {
    const text = String(raw ?? "").trim();
    const match = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(text);
    if (!match) {
        throw new MdbError(`Invalid backup time '${raw}' — expected HH:MM (24h), e.g. 03:00`, "BACKUP_SCHEDULE_INVALID");
    }
    return `${match[1]!.padStart(2, "0")}:${match[2]}`;
}

/**
 * Parse a backup schedule:
 *
 * - `daily` → every day
 * - `weekly:sun` (or `weekly:sunday`, or just `sun`) → that weekday
 * - `monthly:first` → the 1st of the month
 * - `monthly:last` → the last day of the month (`*-*-~01`)
 *
 * `time` is the time of day (`03:00` by default).
 */
export function parseBackupSchedule(raw: string, time = "03:00"): BackupSchedule {
    const input = String(raw ?? "").trim().toLowerCase();
    const at = parseBackupTime(time);
    const hhmm = `${at}:00`;

    if (input === "daily") {
        return { canonical: "daily", kind: "daily", time: at, label: `every day at ${at}`, onCalendar: `*-*-* ${hhmm}` };
    }
    if (input === "monthly:first") {
        return {
            canonical: "monthly:first", kind: "monthly-first", time: at,
            label: `the first day of the month at ${at}`, onCalendar: `*-*-01 ${hhmm}`,
        };
    }
    if (input === "monthly:last") {
        return {
            canonical: "monthly:last", kind: "monthly-last", time: at,
            label: `the last day of the month at ${at}`, onCalendar: `*-*-~01 ${hhmm}`,
        };
    }

    const weekly = /^(?:weekly:)?([a-z]+)$/.exec(input);
    const weekday = weekly ? WEEKDAYS[weekly[1]!] : undefined;
    if (weekday) {
        return {
            canonical: `weekly:${weekday.toLowerCase()}`,
            kind: "weekly",
            weekday,
            time: at,
            label: `every ${WEEKDAY_LABELS[weekday]} at ${at}`,
            onCalendar: `${weekday} *-*-* ${hhmm}`,
        };
    }

    throw new MdbError(
        `Invalid backup schedule '${raw}' — expected daily, weekly:<day> (weekly:sun), monthly:first or monthly:last`,
        "BACKUP_SCHEDULE_INVALID",
    );
}

const pad = (n: number) => String(n).padStart(2, "0");

/** `mdb-2026-12-24_03-00-00.archive.gz` — sortable, so the newest archives sort last. */
export function backupArchiveName(at: Date, compress = true): string {
    const stamp = `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}_${pad(at.getHours())}-${pad(at.getMinutes())}-${pad(at.getSeconds())}`;
    return `mdb-${stamp}.archive${compress ? ".gz" : ""}`;
}

/** The name shape mdb writes — anything else in the directory is never touched. */
export const BACKUP_ARCHIVE_RE = /^mdb-\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}\.(archive(\.gz)?|tar)$/;

export function isBackupArchive(name: string): boolean {
    return BACKUP_ARCHIVE_RE.test(name);
}

/**
 * The archives to delete after a backup: everything older than the newest
 * `keep`. Only names matching the mdb archive shape are considered — a file
 * someone else put in the directory is never a candidate.
 */
export function selectExpiredArchives(names: string[], keep: number): string[] {
    const archives = names.filter(isBackupArchive).sort((a, b) => b.localeCompare(a)); // newest first
    const count = Math.max(0, Math.floor(Number(keep)));
    if (archives.length <= count) return [];
    return archives.slice(count);
}

export type BackupCredentials = { username: string; password: string; authDb: string; dedicated: boolean };

/**
 * Who the backup/restore connects as when `auth.enabled`:
 *
 * 1. the **dedicated backup user** — `backup.username` + `backup.password`
 *    (roles `backup` + `restore` on `backup.authDb`, `admin` by default);
 * 2. otherwise the admin account — `auth.username` + `auth.password`.
 *
 * An empty password falls back to the environment: `MDB_BACKUP_PASSWORD`, then
 * `MDB_ADMIN_PASSWORD` (the systemd unit loads `/etc/mdb/backup.env`).
 */
export function backupCredentials(
    config: MdbConfig,
    env: Record<string, string | undefined> = process.env,
): BackupCredentials {
    const dedicated = Boolean(config.backup.username);
    const username = config.backup.username || config.auth.username;
    if (!username) {
        throw new MdbError(
            config.backup.host
                ? "backup.host is set (an external server) but no backup.username is configured — set backup.username (and backup.password) for that server"
                : "auth is enabled but no username is available — set auth.username",
            "BACKUP_NO_USERNAME",
        );
    }
    const authDb = config.backup.authDb || config.auth.db;

    let password = "";
    if (config.backup.password) password = config.backup.password;
    else if (!dedicated && config.auth.password) password = config.auth.password;
    else password = env.MDB_BACKUP_PASSWORD || env.MDB_ADMIN_PASSWORD || "";

    if (!password) {
        throw new MdbError(
            dedicated
                ? "auth is enabled and backup.username is set, but no backup password is available — set backup.password, or MDB_BACKUP_PASSWORD (in /etc/mdb/backup.env for the timer)"
                : "auth is enabled but no password is available for the backup — set backup.username + backup.password, auth.password, or MDB_ADMIN_PASSWORD (in /etc/mdb/backup.env for the timer)",
            "BACKUP_NO_PASSWORD",
        );
    }
    return { username, password, authDb, dedicated };
}

/** The `host:port` a backup/restore talks to — `[backup] host/port`, else this server. */
export function backupTarget(config: MdbConfig): { host: string; port: number; external: boolean } {
    const external = config.backup.host !== "";
    const first = (config.mongod.bind_ip ?? "").split(",")[0]!.trim();
    const localHost = !first || first === "0.0.0.0" || first === "::" ? "127.0.0.1" : first;
    const host = external ? config.backup.host : localHost;
    const port = config.backup.port > 0 ? config.backup.port : config.mongod.port;
    return { host, port, external };
}

/**
 * The `mongodb://` URI mongodump / mongorestore connect to.
 *
 * Target: `[backup] host` + `backup.port` when set (a remote server), else this
 * host (`mongod.bind_ip` / `127.0.0.1`) on `mongod.port`.
 * Credentials: the dedicated backup user if `backup.username` is set, the admin
 * otherwise — only when `auth.enabled`.
 */
export function backupUri(config: MdbConfig, env: Record<string, string | undefined> = process.env): string {
    const { host, port } = backupTarget(config);
    const address = `${host.includes(":") && !host.startsWith("[") ? `[${host}]` : host}:${port}`;

    // an external target (backup.host) always needs credentials — the local auth.enabled only describes this server
    if (!config.auth.enabled && !config.backup.host) return `mongodb://${address}`;

    const { username, password, authDb } = backupCredentials(config, env);
    return `mongodb://${encodeURIComponent(username)}:${encodeURIComponent(password)}@${address}/?authSource=${encodeURIComponent(authDb)}`;
}

/**
 * The `mongosh` command that creates the dedicated backup user — roles
 * `backup` + `restore` on `admin` (the built-in least-privilege roles).
 * Run during the install bootstrap:
 * - standalone: while `authorization` is still disabled (no credentials needed);
 * - replica set: `security.keyFile` implies authorization, the localhost exception
 *   is closed once the first user exists — `authenticate: true` passes the admin
 *   credentials to mongosh (`auth.username` / `auth.password` or `MDB_ADMIN_PASSWORD`).
 *
 * The backup password comes from `backup.password`, or `MDB_BACKUP_PASSWORD` when empty.
 */
export function createBackupUserCommand(config: MdbConfig, options: { authenticate?: boolean } = {}): string {
    const user = config.backup.username || "mdb_backup";
    const db = config.backup.authDb || config.auth.db;
    const password = config.backup.password ? JSON.stringify(config.backup.password) : "process.env.MDB_BACKUP_PASSWORD";
    const create =
        `db.getSiblingDB(${JSON.stringify(db)})` +
        `.createUser({user: ${JSON.stringify(user)}, pwd: ${password}, ` +
        `roles: [{role: "backup", db: "admin"}, {role: "restore", db: "admin"}]})`;
    // a replica set replicates the user: on the other members the createUser is already done
    const script = config.replicaSet.name ? tolerateExistingUser(create) : create;

    let auth = "";
    if (options.authenticate) {
        const adminPassword = config.auth.password ? shellQuote(config.auth.password) : '"$MDB_ADMIN_PASSWORD"';
        auth = ` --username ${shellQuote(config.auth.username)} --password ${adminPassword} --authenticationDatabase ${shellQuote(config.auth.db)}`;
    }
    return `mongosh --quiet --host 127.0.0.1 --port ${config.mongod.port}${auth} --eval ${shellQuote(script)}`;
}

/** The `mongodump` command: one archive file, gzipped unless `backup.compress = false`. */
export function backupDumpCommand(config: MdbConfig, file: string, env: Record<string, string | undefined> = process.env): string {
    const args = ["mongodump", `--uri=${shellQuote(backupUri(config, env))}`, `--archive=${shellQuote(file)}`];
    if (config.backup.compress) args.push("--gzip");
    return args.join(" ");
}

/** `mdb-2026-12-24_03-00-00.tar` — a Percona hot backup tar archive (createBackup). */
export function hotBackupName(at: Date): string {
    const stamp = `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}_${pad(at.getHours())}-${pad(at.getMinutes())}-${pad(at.getSeconds())}`;
    return `mdb-${stamp}.tar`;
}

/**
 * The Percona **hot backup** command — `createBackup` on the admin database:
 * a physical backup of the running server (WiredTiger), saved as a tar archive.
 * It replaces `mongodump` when `backup.hot = true`. PSMDB only.
 *
 * https://docs.percona.com/percona-server-for-mongodb/8.0/hot-backup.html
 */
export function hotBackupCommand(config: MdbConfig, file: string, env: Record<string, string | undefined> = process.env): string {
    const { host, port } = backupTarget(config);
    const connected = Boolean(config.auth.enabled) || Boolean(config.backup.host);
    let auth = "";
    if (connected) {
        const { username, password, authDb } = backupCredentials(config, env);
        auth = ` --username ${shellQuote(username)} --password ${shellQuote(password)} --authenticationDatabase ${shellQuote(authDb)}`;
    }
    const script =
        `const r = db.getSiblingDB("admin").runCommand({createBackup: 1, archive: ${JSON.stringify(file)}}); ` +
        `if (!r.ok) { printjson(r); quit(1) }`;
    return `mongosh --quiet --host ${host} --port ${port}${auth} --eval ${shellQuote(script)}`;
}

// ── systemd units ───────────────────────────────────────────────────────────

export const BACKUP_SERVICE = "mdb-backup.service";
export const BACKUP_TIMER = "mdb-backup.timer";
export const BACKUP_SERVICE_PATH = `/etc/systemd/system/${BACKUP_SERVICE}`;
export const BACKUP_TIMER_PATH = `/etc/systemd/system/${BACKUP_TIMER}`;
export const BACKUP_ENV_FILE = "/etc/mdb/backup.env";

/** The service unit — runs `mdb backup run` once per timer firing. */
export function backupServiceUnit(config: MdbConfig, execStart = "mdb backup run"): string {
    return `[Unit]
Description=mdb — MongoDB archive backup
After=network.target ${config.service.name}.service

[Service]
Type=oneshot
ExecStart=${execStart}
EnvironmentFile=-${BACKUP_ENV_FILE}
Nice=10
IOSchedulingClass=idle
`;
}

/** The timer unit — the schedule as an `OnCalendar=`; `Persistent=true` catches up after downtime. */
export function backupTimerUnit(config: MdbConfig): string {
    const schedule = parseBackupSchedule(config.backup.schedule, config.backup.time);
    return `[Unit]
Description=mdb — MongoDB archive backup (${schedule.label})

[Timer]
OnCalendar=${schedule.onCalendar}
Persistent=true
Unit=${BACKUP_SERVICE}

[Install]
WantedBy=timers.target
`;
}

/**
 * The `ExecStart` for the backup service unit — how systemd can invoke this CLI:
 * the script path when installed (`/usr/local/bin/mdb backup run`), or
 * `bun <script> backup run` when running from a checkout (`.ts`).
 */
export function backupExecStart(argv: string[] = process.argv, execPath: string = process.execPath): string {
    const script = argv[1] ?? "mdb";
    if (script.endsWith(".ts")) return `${execPath} ${script} backup run`;
    const resolved = script.startsWith("/") ? script : (Bun.which(script) ?? "mdb");
    return `${resolved} backup run`;
}

/** The install steps for the backup timer: directory, both unit files, enable the timer. */
export function backupInstallSteps(config: MdbConfig, execStart = "mdb backup run"): PlanStep[] {
    const dir = config.backup.directory;
    const schedule = parseBackupSchedule(config.backup.schedule, config.backup.time);
    return [
        {
            id: "backup-dir",
            title: `Create the backup directory (${dir})`,
            // a hot backup (createBackup) is written by the mongod user — the directory must belong to it
            command: config.backup.hot
                ? `sudo install -d -o mongodb -g mongodb -m 750 ${shellQuote(dir)}`
                : `sudo mkdir -p ${shellQuote(dir)} && sudo chmod 700 ${shellQuote(dir)}`,
        },
        {
            id: "backup-units",
            title: `Write the backup units (${BACKUP_SERVICE}, ${BACKUP_TIMER} — ${schedule.label})`,
            command:
                `sudo tee ${BACKUP_SERVICE_PATH} > /dev/null <<'EOF'\n${backupServiceUnit(config, execStart)}EOF\n` +
                `sudo tee ${BACKUP_TIMER_PATH} > /dev/null <<'EOF'\n${backupTimerUnit(config)}EOF`,
        },
        {
            id: "backup-timer",
            title: `Enable the backup timer (${schedule.label})`,
            command: `sudo systemctl daemon-reload && sudo systemctl enable --now ${BACKUP_TIMER}`,
        },
    ];
}

/** The uninstall steps for the backup timer — the archive directory is left untouched. */
export function backupUninstallSteps(): PlanStep[] {
    return [
        {
            id: "backup-timer-off",
            title: `Disable the backup timer (${BACKUP_TIMER})`,
            command: `sudo systemctl disable --now ${BACKUP_TIMER} || true`,
        },
        {
            id: "backup-units-rm",
            title: "Remove the backup unit files (archives are kept)",
            command: `sudo rm -f ${BACKUP_SERVICE_PATH} ${BACKUP_TIMER_PATH} && sudo systemctl daemon-reload`,
        },
    ];
}

// ── runtime ─────────────────────────────────────────────────────────────────

export type BackupEntry = { name: string; bytes: number; modified: Date };

/** The archives present in the backup directory, newest first. */
export async function listBackups(config: MdbConfig): Promise<BackupEntry[]> {
    const dir = config.backup.directory;
    let names: string[];
    try {
        names = await readdir(dir);
    } catch (err: any) {
        if (err?.code === "ENOENT") return [];
        if (err?.code === "EACCES" || err?.code === "EPERM") {
            throw new MdbError(
                `cannot read the backup directory ${dir} — run with sudo, or set backup.directory to a directory you can read`,
                "BACKUP_DIR_UNREADABLE",
            );
        }
        throw err;
    }
    const entries: BackupEntry[] = [];
    for (const name of names.filter(isBackupArchive)) {
        const info = await stat(join(dir, name));
        entries.push({ name, bytes: info.size, modified: info.mtime });
    }
    return entries.sort((a, b) => b.name.localeCompare(a.name));
}

export type BackupRunResult = {
    archive: string;
    bytes: number;
    pruned: string[];
    kept: number;
    /** The destinations the archive was sent to (`s3://…`, `sftp://…`), joined by `, ` — null when `backup.destination` is empty. */
    destination: string | null;
};

/** Write one run to the DuckDB journal — a journal failure never fails the backup. */
async function journalRun(record: Parameters<typeof recordBackupRun>[0], path?: string): Promise<void> {
    try {
        await recordBackupRun(record, { path });
    } catch (err: any) {
        console.error(`mdb: could not record the backup in the journal: ${err?.message ?? err}`);
    }
}

/**
 * Run one archive backup now: `mongodump --archive` into the backup directory,
 * then delete the archives past `keep`. The retention only runs after a
 * **successful** dump — a failed backup never deletes an old archive.
 *
 * Every run — success or failure — is appended to the persistent DuckDB journal
 * (`journalPath`), unless `journal: false`.
 */
export async function runBackup(
    config: MdbConfig,
    options: {
        at?: Date;
        journal?: boolean;
        journalPath?: string;
        env?: Record<string, string | undefined>;
        /** Inject the transfer (the tests) — see `sendArchive`. */
        send?: Pick<SendOptions, "exec" | "fetch">;
    } = {},
): Promise<BackupRunResult> {
    const dir = config.backup.directory;
    await mkdir(dir, { recursive: true, mode: 0o700 });

    const startedAt = new Date();
    const hot = config.backup.hot;
    const name = hot ? hotBackupName(options.at ?? startedAt) : backupArchiveName(options.at ?? startedAt, config.backup.compress);
    const file = join(dir, name);
    // the OS secret store (Bun.secrets) supplies the password when the config/env don't
    const env = await resolveBackupEnv(config, options.env ?? process.env);
    if (hot) assertPsmdbEdition(config);
    const command = hot ? hotBackupCommand(config, file, env) : backupDumpCommand(config, file, env);

    // an explicit env: Bun.spawn snapshots process.env, a PATH changed at run time would be ignored
    const child = Bun.spawn(["bash", "-c", command], { stdout: "inherit", stderr: "inherit", env });
    const code = await child.exited;
    if (code !== 0) {
        const message = hot ? `createBackup failed (exit ${code})` : `mongodump failed (exit ${code})`;
        if (options.journal !== false) {
            await journalRun(
                {
                    startedAt: startedAt.toISOString(),
                    finishedAt: new Date().toISOString(),
                    status: "error",
                    archive: null,
                    bytes: null,
                    durationMs: Date.now() - startedAt.getTime(),
                    pruned: 0,
                    error: message,
                },
                options.journalPath,
            );
        }
        throw new MdbError(`${message} — no archive written, retention not applied`, "BACKUP_FAILED");
    }

    const size = (await stat(file)).size;

    // The transfer goes BEFORE the retention: a failed send never deletes an old local archive.
    // Every destination of `backup.destination` receives the archive; a failure on one does not stop the others.
    let destination: string | null = null;
    if (destinationEnabled(config)) {
        let summary;
        try {
            summary = await sendArchive(config, file, { env, ...(options.send ?? {}) });
        } catch (err: any) {
            summary = { sent: [], failed: [{ index: 0, code: "DESTINATION_FAILED", message: String(err?.message ?? err) }] };
        }
        if (summary.failed.length) {
            const sentTargets = summary.sent.map((r) => r.target);
            const message = `send failed — ${summary.failed.map((f) => `[${f.index}] ${f.message}`).join("; ")}`;
            if (options.journal !== false) {
                await journalRun(
                    {
                        startedAt: startedAt.toISOString(),
                        finishedAt: new Date().toISOString(),
                        status: "error",
                        archive: file,
                        bytes: size,
                        durationMs: Date.now() - startedAt.getTime(),
                        pruned: 0,
                        error: message,
                        destination: sentTargets.length ? sentTargets.join(", ") : null,
                    },
                    options.journalPath,
                );
            }
            throw new MdbError(message, summary.failed[0]!.code);
        }
        destination = summary.sent.map((r) => r.target).join(", ");
    }

    const names = (await readdir(dir)).filter(isBackupArchive);
    const pruned = selectExpiredArchives(names, config.backup.keep);
    for (const old of pruned) await rm(join(dir, old), { force: true });
    const kept = Math.min(names.length, config.backup.keep);

    if (options.journal !== false) {
        await journalRun(
            {
                startedAt: startedAt.toISOString(),
                finishedAt: new Date().toISOString(),
                status: "success",
                archive: file,
                bytes: size,
                durationMs: Date.now() - startedAt.getTime(),
                pruned: pruned.length,
                error: null,
                destination,
            },
            options.journalPath,
        );
    }

    return { archive: file, bytes: size, pruned, kept, destination };
}

// ── restore ─────────────────────────────────────────────────────────────────

export type RestoreOptions = {
    /** `--drop`: drop each collection before restoring it (default true). */
    drop?: boolean;
    /** `--nsInclude=<db>.<collection>` — restore only these namespaces (repeatable). */
    nsInclude?: string[];
    /** `--nsExclude=<db>.<collection>` — skip these namespaces (repeatable). */
    nsExclude?: string[];
    /** `--dryRun`: validate the archive and list what would be restored, write nothing. */
    dryRun?: boolean;
};

export type RestoreResult = { archive: string; dryRun: boolean; restored: boolean };

/** A `.tar` archive is a Percona **hot backup** (`createBackup`) — restored at file level, not with mongorestore. */
export function isHotArchive(file: string): boolean {
    return file.toLowerCase().endsWith(".tar");
}

/**
 * The steps to restore a `.tar` hot backup (Percona docs — "Restoring data
 * from backup"): stop mongod → clean the data directory → extract the archive
 * → chown `mongodb` → start mongod.
 *
 * https://docs.percona.com/percona-server-for-mongodb/8.0/hot-backup.html
 */
export function hotRestorePlan(config: MdbConfig, file: string): PlanStep[] {
    const service = config.service.name;
    const dbpath = config.mongod.dbpath;
    return [
        {
            id: "restore-verify",
            title: `Check the archive (${file})`,
            command: `tar -tf ${shellQuote(file)} > /dev/null`,
        },
        { id: "restore-stop", title: `Stop the ${service} service`, command: `sudo systemctl stop ${service}` },
        {
            id: "restore-clean",
            title: `Clean the data directory (${dbpath})`,
            command: `sudo find ${shellQuote(dbpath)} -mindepth 1 -delete`,
        },
        {
            id: "restore-extract",
            title: `Extract the hot backup → ${dbpath}`,
            command: `sudo tar -xf ${shellQuote(file)} -C ${shellQuote(dbpath)}`,
        },
        {
            id: "restore-chown",
            title: `Give the data directory back to mongodb`,
            command: `sudo chown -R mongodb:mongodb ${shellQuote(dbpath)}`,
        },
        { id: "restore-start", title: `Start the ${service} service`, command: `sudo systemctl start ${service}` },
    ];
}

/** The `.tar` restore, step by step — the service is restarted if a step fails after the stop. */
export async function runHotRestore(
    config: MdbConfig,
    file: string,
    options: { dryRun?: boolean; run?: (command: string) => Promise<number> } = {},
): Promise<{ ok: boolean; error?: string }> {
    const run =
        options.run ??
        (async (command: string) => {
            const child = Bun.spawn(["bash", "-c", command], { stdout: "inherit", stderr: "inherit", stdin: "inherit" });
            return await child.exited;
        });

    const plan = hotRestorePlan(config, file);
    if (options.dryRun) {
        // validate only — tar -tf reads the archive, nothing is stopped or written
        const code = await run(plan[0]!.command);
        return code === 0 ? { ok: true } : { ok: false, error: `archive check failed (exit ${code})` };
    }

    let stopped = false;
    for (const step of plan) {
        const code = await run(step.command);
        if (step.id === "restore-stop" && code === 0) stopped = true;
        if (code !== 0) {
            if (stopped) await run(`sudo systemctl start ${config.service.name}`);
            return { ok: false, error: `step '${step.id}' failed (exit ${code})` };
        }
    }
    return { ok: true };
}

/** A namespace pattern is `db.collection` with an optional `*` — nothing a shell could abuse. */
export function assertNamespacePattern(kind: string, pattern: string): string {
    const value = String(pattern ?? "").trim();
    if (!/^[A-Za-z0-9_$.\-*]+$/.test(value) || !value.includes(".")) {
        throw new MdbError(
            `Invalid ${kind} '${pattern}' — expected <db>.<collection> (e.g. app.users or app.*)`,
            "RESTORE_NAMESPACE_INVALID",
        );
    }
    return value;
}

/** Resolve an archive argument — a bare file name is looked up in `backup.directory`. */
export function resolveArchivePath(config: MdbConfig, archive: string): string {
    const value = String(archive ?? "").trim();
    if (!value) throw new MdbError("An archive file is required — run `mdb backup list` to see them", "BACKUP_ARCHIVE_REQUIRED");
    return value.startsWith("/") ? value : join(config.backup.directory, value);
}

/**
 * The `mongorestore` command for an archive file:
 *
 *   mongorestore --uri='…' --archive='<file>' --gzip --drop [--nsInclude=…] [--nsExclude=…] [--dryRun]
 *
 * `--gzip` is added for a `.gz` archive (that is how `mdb backup run` writes them when
 * `backup.compress = true`).
 */
export function restoreCommand(
    config: MdbConfig,
    archive: string,
    options: RestoreOptions = {},
    env: Record<string, string | undefined> = process.env,
): string {
    const file = resolveArchivePath(config, archive);
    const args = ["mongorestore", `--uri=${shellQuote(backupUri(config, env))}`, `--archive=${shellQuote(file)}`];
    if (file.endsWith(".gz")) args.push("--gzip");
    if (options.drop !== false) args.push("--drop");
    for (const pattern of options.nsInclude ?? []) args.push(`--nsInclude=${shellQuote(assertNamespacePattern("nsInclude", pattern))}`);
    for (const pattern of options.nsExclude ?? []) args.push(`--nsExclude=${shellQuote(assertNamespacePattern("nsExclude", pattern))}`);
    if (options.dryRun) args.push("--dryRun");
    return args.join(" ");
}

/**
 * Restore an archive now: `mongorestore --archive` into the server, then record
 * the run in the DuckDB journal (unless `journal: false`). With `drop` (default
 * true) each collection present in the archive is dropped first — that is what
 * makes the restore reproduce the backed-up state.
 */
export async function restoreBackup(
    config: MdbConfig,
    archive: string,
    options: RestoreOptions & {
        env?: Record<string, string | undefined>;
        journal?: boolean;
        journalPath?: string;
        /** Test hook — runs one shell command and returns its exit code. */
        run?: (command: string) => Promise<number>;
    } = {},
): Promise<RestoreResult> {
    const file = resolveArchivePath(config, archive);
    if (!(await Bun.file(file).exists())) {
        throw new MdbError(`Archive not found: ${file} — run \`mdb backup list\` to see the archives`, "BACKUP_ARCHIVE_NOT_FOUND");
    }

    const hot = isHotArchive(file);
    if (hot && (options.drop === false || options.nsInclude?.length || options.nsExclude?.length)) {
        throw new MdbError(
            "a .tar hot backup restores the whole data directory — --no-drop, --ns-include and --ns-exclude only apply to mongodump archives",
            "RESTORE_OPTION_UNSUPPORTED",
        );
    }

    const startedAt = new Date();
    let code = 0;
    let hotError: string | undefined;
    if (hot) {
        const result = await runHotRestore(config, file, { dryRun: options.dryRun, run: options.run });
        if (!result.ok) {
            hotError = result.error;
            code = 1;
        }
    } else {
        const env = await resolveBackupEnv(config, options.env ?? process.env);
        const command = restoreCommand(config, file, options, env);
        const child = Bun.spawn(["bash", "-c", command], { stdout: "inherit", stderr: "inherit", env });
        code = await child.exited;
    }

    if (options.journal !== false && !options.dryRun) {
        const { recordRestoreRun } = await import("./journal");
        try {
            await recordRestoreRun(
                {
                    startedAt: startedAt.toISOString(),
                    finishedAt: new Date().toISOString(),
                    status: code === 0 ? "success" : "error",
                    archive: file,
                    durationMs: Date.now() - startedAt.getTime(),
                    error: code === 0 ? null : (hot ? (hotError ?? "hot restore failed") : `mongorestore failed (exit ${code})`),
                },
                { path: options.journalPath },
            );
        } catch (err: any) {
            console.error(`mdb: could not record the restore in the journal: ${err?.message ?? err}`);
        }
    }

    if (code !== 0) {
        const why = hot ? (hotError ?? "hot restore failed") : `mongorestore failed (exit ${code})`;
        throw new MdbError(`${why} — restore from ${file} unsuccessful`, "RESTORE_FAILED");
    }
    return { archive: file, dryRun: options.dryRun === true, restored: !options.dryRun };
}
