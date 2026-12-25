import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { mkdir } from "node:fs/promises";
import { DuckDBInstance, type DuckDBConnection } from "@duckdb/node-api";
import { MdbError } from "./errors";

/**
 * The persistent journal — a local **DuckDB** file, through the node_neo client
 * (`@duckdb/node-api`, DuckDB 2.0).
 * https://duckdb.org/docs/2.0/clients/node_neo/overview
 *
 * One row per backup run: when it started/ended, success or error, the archive
 * file, its size, the duration, how many old archives were pruned. The archive
 * directory stays the source of truth for what exists; the journal is the
 * history of what happened.
 *
 *   MDB_STATE  →  $XDG_STATE_HOME/mdb/mdb.duckdb  →  ~/.local/state/mdb/mdb.duckdb
 */

export type BackupStatus = "success" | "error";

export type BackupRunRecord = {
    startedAt: string;
    finishedAt: string;
    status: BackupStatus;
    archive: string | null;
    bytes: number | null;
    durationMs: number;
    pruned: number;
    error: string | null;
    /** Where a successful run sent its archive (`s3://bucket/…`, `sftp://…`) — null when no destination. */
    destination?: string | null;
};

export type BackupRunRow = BackupRunRecord & { id: number };

export type RestoreRunRecord = {
    startedAt: string;
    finishedAt: string;
    status: BackupStatus;
    archive: string;
    durationMs: number;
    error: string | null;
};

export type RestoreRunRow = RestoreRunRecord & { id: number };

export type BackupSummary = {
    runs: number;
    ok: number;
    failed: number;
    bytes: number;
    lastOk: BackupRunRow | null;
    lastError: BackupRunRow | null;
};

/** Where the journal lives — `MDB_STATE`, then the XDG state directory. */
export function journalPath(override?: string): string {
    if (override?.trim()) return override.trim();
    if (process.env.MDB_STATE) return process.env.MDB_STATE;
    const base = process.env.XDG_STATE_HOME || join(homedir(), ".local", "state");
    return join(base, "mdb", "mdb.duckdb");
}

const SCHEMA = [
    `CREATE TABLE IF NOT EXISTS backup_runs (
        id BIGINT,
        started_at TIMESTAMPTZ,
        finished_at TIMESTAMPTZ,
        status VARCHAR,
        archive VARCHAR,
        bytes BIGINT,
        duration_ms BIGINT,
        pruned INTEGER,
        error VARCHAR,
        destination VARCHAR
    )`,
    `CREATE SEQUENCE IF NOT EXISTS backup_runs_id_seq`,
    // an older journal has no `destination` column yet — added in place
    `ALTER TABLE backup_runs ADD COLUMN IF NOT EXISTS destination VARCHAR`,
    `CREATE TABLE IF NOT EXISTS restore_runs (
        id BIGINT,
        started_at TIMESTAMPTZ,
        finished_at TIMESTAMPTZ,
        status VARCHAR,
        archive VARCHAR,
        duration_ms BIGINT,
        error VARCHAR
    )`,
    `CREATE SEQUENCE IF NOT EXISTS restore_runs_id_seq`,
];

type JournalHandle = { path: string; connection: DuckDBConnection; close: () => Promise<void> };

async function openJournal(path?: string): Promise<JournalHandle> {
    const file = journalPath(path);
    try {
        if (file !== ":memory:") await mkdir(dirname(file), { recursive: true });
        const instance = await DuckDBInstance.create(file);
        const connection = await instance.connect();
        for (const statement of SCHEMA) await connection.run(statement);
        return {
            path: file,
            connection,
            // CHECKPOINT flushes the WAL into the database file, so no .wal is left behind
            close: async () => {
                try {
                    await connection.run("CHECKPOINT");
                } catch {
                    // the data is already in the WAL — a failed checkpoint is not an error
                }
                connection.closeSync();
            },
        };
    } catch (err: any) {
        throw new MdbError(`Cannot open the mdb journal (${file}): ${err?.message ?? err}`, "JOURNAL_UNAVAILABLE");
    }
}

const toNumber = (value: unknown): number => (typeof value === "bigint" ? Number(value) : Number(value ?? 0));
const toIso = (value: unknown): string => (value instanceof Date ? value.toISOString() : String(value));

function toRow(raw: Record<string, unknown>): BackupRunRow {
    return {
        id: toNumber(raw.id),
        startedAt: toIso(raw.started_at),
        finishedAt: toIso(raw.finished_at),
        status: raw.status === "success" ? "success" : "error",
        archive: raw.archive === null || raw.archive === undefined ? null : String(raw.archive),
        bytes: raw.bytes === null || raw.bytes === undefined ? null : toNumber(raw.bytes),
        durationMs: toNumber(raw.duration_ms),
        pruned: toNumber(raw.pruned),
        error: raw.error === null || raw.error === undefined ? null : String(raw.error),
        destination: raw.destination === null || raw.destination === undefined ? null : String(raw.destination),
    };
}

/** Append one backup run to the journal (DuckDB file, created if missing). */
export async function recordBackupRun(record: BackupRunRecord, options: { path?: string } = {}): Promise<BackupRunRow> {
    const journal = await openJournal(options.path);
    try {
        const reader = await journal.connection.runAndReadAll(
            `INSERT INTO backup_runs
               (id, started_at, finished_at, status, archive, bytes, duration_ms, pruned, error, destination)
             VALUES (nextval('backup_runs_id_seq'), $startedAt, $finishedAt, $status, $archive, $bytes, $durationMs, $pruned, $error, $destination)
             RETURNING *`,
            {
                startedAt: record.startedAt,
                finishedAt: record.finishedAt,
                status: record.status,
                archive: record.archive,
                bytes: record.bytes === null ? null : BigInt(record.bytes),
                durationMs: BigInt(record.durationMs),
                pruned: record.pruned,
                error: record.error,
                destination: record.destination ?? null,
            },
        );
        return toRow(reader.getRowObjectsJS()[0] as Record<string, unknown>);
    } finally {
        await journal.close();
    }
}

/** The most recent runs, newest first. */
export async function listBackupRuns(options: { limit?: number; path?: string } = {}): Promise<BackupRunRow[]> {
    const journal = await openJournal(options.path);
    try {
        const limit = Math.max(1, Math.floor(Number(options.limit ?? 20)));
        const reader = await journal.connection.runAndReadAll(
            `SELECT * FROM backup_runs ORDER BY started_at DESC, id DESC LIMIT $limit`,
            { limit },
        );
        return reader.getRowObjectsJS().map((row) => toRow(row as Record<string, unknown>));
    } finally {
        await journal.close();
    }
}

/** Totals across the whole journal — how many runs, how many bytes, the last of each outcome. */
export async function backupSummary(options: { path?: string } = {}): Promise<BackupSummary> {
    const journal = await openJournal(options.path);
    try {
        const totals = await journal.connection.runAndReadAll(
            `SELECT COUNT(*) AS runs,
                    COUNT(*) FILTER (WHERE status = 'success') AS ok,
                    COUNT(*) FILTER (WHERE status = 'error') AS failed,
                    COALESCE(SUM(bytes), 0) AS bytes
               FROM backup_runs`,
        );
        const row = totals.getRowObjectsJS()[0] as Record<string, unknown>;

        const last = async (status: BackupStatus): Promise<BackupRunRow | null> => {
            const reader = await journal.connection.runAndReadAll(
                `SELECT * FROM backup_runs WHERE status = $status ORDER BY started_at DESC, id DESC LIMIT 1`,
                { status },
            );
            const found = reader.getRowObjectsJS()[0];
            return found ? toRow(found as Record<string, unknown>) : null;
        };

        return {
            runs: toNumber(row.runs),
            ok: toNumber(row.ok),
            failed: toNumber(row.failed),
            bytes: toNumber(row.bytes),
            lastOk: await last("success"),
            lastError: await last("error"),
        };
    } finally {
        await journal.close();
    }
}

function toRestoreRow(raw: Record<string, unknown>): RestoreRunRow {
    return {
        id: toNumber(raw.id),
        startedAt: toIso(raw.started_at),
        finishedAt: toIso(raw.finished_at),
        status: raw.status === "success" ? "success" : "error",
        archive: String(raw.archive),
        durationMs: toNumber(raw.duration_ms),
        error: raw.error === null || raw.error === undefined ? null : String(raw.error),
    };
}

/** Append one restore to the journal (DuckDB file, created if missing). */
export async function recordRestoreRun(record: RestoreRunRecord, options: { path?: string } = {}): Promise<RestoreRunRow> {
    const journal = await openJournal(options.path);
    try {
        const reader = await journal.connection.runAndReadAll(
            `INSERT INTO restore_runs (id, started_at, finished_at, status, archive, duration_ms, error)
             VALUES (nextval('restore_runs_id_seq'), $startedAt, $finishedAt, $status, $archive, $durationMs, $error)
             RETURNING *`,
            {
                startedAt: record.startedAt,
                finishedAt: record.finishedAt,
                status: record.status,
                archive: record.archive,
                durationMs: BigInt(record.durationMs),
                error: record.error,
            },
        );
        return toRestoreRow(reader.getRowObjectsJS()[0] as Record<string, unknown>);
    } finally {
        await journal.close();
    }
}

/** The most recent restores, newest first. */
export async function listRestoreRuns(options: { limit?: number; path?: string } = {}): Promise<RestoreRunRow[]> {
    const journal = await openJournal(options.path);
    try {
        const limit = Math.max(1, Math.floor(Number(options.limit ?? 20)));
        const reader = await journal.connection.runAndReadAll(
            `SELECT * FROM restore_runs ORDER BY started_at DESC, id DESC LIMIT $limit`,
            { limit },
        );
        return reader.getRowObjectsJS().map((row) => toRestoreRow(row as Record<string, unknown>));
    } finally {
        await journal.close();
    }
}
