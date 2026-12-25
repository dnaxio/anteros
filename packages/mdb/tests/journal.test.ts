import { afterAll, describe, it, expect } from "bun:test";
import { mkdtemp, rm, writeFile, chmod, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultConfig } from "../lib/config";
import { MdbError } from "../lib/errors";
import { backupSummary, journalPath, listBackupRuns, recordBackupRun } from "../lib/journal";
import { runBackup } from "../lib/backup";

const tmp = await mkdtemp(join(tmpdir(), "mdb-journal-"));
afterAll(async () => {
    await rm(tmp, { recursive: true, force: true });
});

let seq = 0;
const dbPath = () => join(tmp, `journal-${++seq}.duckdb`);

describe("journal path", () => {
    it("is MDB_STATE, then $XDG_STATE_HOME/mdb/mdb.duckdb, then ~/.local/state/mdb/mdb.duckdb", () => {
        const saved = { MDB_STATE: process.env.MDB_STATE, XDG_STATE_HOME: process.env.XDG_STATE_HOME };
        try {
            delete process.env.MDB_STATE;
            delete process.env.XDG_STATE_HOME;
            expect(journalPath()).toMatch(/\/\.local\/state\/mdb\/mdb\.duckdb$/);
            process.env.XDG_STATE_HOME = "/srv/state";
            expect(journalPath()).toBe("/srv/state/mdb/mdb.duckdb");
            process.env.MDB_STATE = "/var/lib/mdb/mdb.duckdb";
            expect(journalPath()).toBe("/var/lib/mdb/mdb.duckdb");
            expect(journalPath("/explicit.duckdb")).toBe("/explicit.duckdb");
        } finally {
            if (saved.MDB_STATE === undefined) delete process.env.MDB_STATE;
            else process.env.MDB_STATE = saved.MDB_STATE;
            if (saved.XDG_STATE_HOME === undefined) delete process.env.XDG_STATE_HOME;
            else process.env.XDG_STATE_HOME = saved.XDG_STATE_HOME;
        }
    });
});

describe("backup journal — DuckDB persistence", () => {
    it("creates the database file and appends a run, returning the stored row", async () => {
        const path = dbPath();
        const row = await recordBackupRun(
            {
                startedAt: "2026-12-24T03:00:00.000Z",
                finishedAt: "2026-12-24T03:00:12.000Z",
                status: "success",
                archive: "/var/backups/mdb/mdb-2026-12-24_03-00-00.archive.gz",
                bytes: 2_400_000,
                durationMs: 12_000,
                pruned: 1,
                error: null,
            },
            { path },
        );
        expect(row.id).toBe(1);
        expect(row.status).toBe("success");
        expect(row.bytes).toBe(2_400_000);
        expect(row.durationMs).toBe(12_000);
        expect(row.pruned).toBe(1);
        expect(row.archive).toContain("mdb-2026-12-24_03-00-00.archive.gz");
        expect(row.startedAt).toBe("2026-12-24T03:00:00.000Z");

        const rows = await listBackupRuns({ path });
        expect(rows).toHaveLength(1);
        expect(rows[0]).toEqual(row);
    });

    it("lists newest first, honours the limit, and survives closing/reopening the file", async () => {
        const path = dbPath();
        for (const [i, day] of ["2026-12-01", "2026-12-08", "2026-12-15", "2026-12-22"].entries()) {
            await recordBackupRun(
                {
                    startedAt: `${day}T03:00:00.000Z`,
                    finishedAt: `${day}T03:00:01.000Z`,
                    status: "success",
                    archive: `/var/backups/mdb/mdb-${day}_03-00-00.archive.gz`,
                    bytes: 1000 * (i + 1),
                    durationMs: 1000,
                    pruned: 0,
                    error: null,
                },
                { path },
            );
        }
        const rows = await listBackupRuns({ path, limit: 10 });
        expect(rows.map((r) => r.startedAt.slice(0, 10))).toEqual(["2026-12-22", "2026-12-15", "2026-12-08", "2026-12-01"]);
        expect(rows.map((r) => r.id)).toEqual([4, 3, 2, 1]);

        const limited = await listBackupRuns({ path, limit: 2 });
        expect(limited.map((r) => r.id)).toEqual([4, 3]);
    });

    it("summarises: runs, ok, failed, bytes, last success and last error", async () => {
        const path = dbPath();
        const base = { durationMs: 500, pruned: 0, archive: null, bytes: null, error: null };
        await recordBackupRun(
            { ...base, startedAt: "2026-12-24T01:00:00.000Z", finishedAt: "2026-12-24T01:00:01.000Z", status: "success", archive: "/a.archive.gz", bytes: 1000 },
            { path },
        );
        await recordBackupRun(
            { ...base, startedAt: "2026-12-24T02:00:00.000Z", finishedAt: "2026-12-24T02:00:01.000Z", status: "error", error: "mongodump failed (exit 1)" },
            { path },
        );
        await recordBackupRun(
            { ...base, startedAt: "2026-12-24T03:00:00.000Z", finishedAt: "2026-12-24T03:00:02.000Z", status: "success", archive: "/b.archive.gz", bytes: 2000 },
            { path },
        );

        const summary = await backupSummary({ path });
        expect(summary.runs).toBe(3);
        expect(summary.ok).toBe(2);
        expect(summary.failed).toBe(1);
        expect(summary.bytes).toBe(3000);
        expect(summary.lastOk!.startedAt).toBe("2026-12-24T03:00:00.000Z");
        expect(summary.lastError!.error).toBe("mongodump failed (exit 1)");
    });

    it("is empty (no error) for a journal that does not exist yet", async () => {
        const summary = await backupSummary({ path: dbPath() });
        expect(summary).toEqual({ runs: 0, ok: 0, failed: 0, bytes: 0, lastOk: null, lastError: null });
        expect(await listBackupRuns({ path: dbPath() })).toEqual([]);
    });

    it("refuses a journal file it cannot create", async () => {
        try {
            await listBackupRuns({ path: "/dev/null/cannot/mdb.duckdb" });
            throw new Error("should have thrown");
        } catch (err: any) {
            expect(err).toBeInstanceOf(MdbError);
            expect(err.code).toBe("JOURNAL_UNAVAILABLE");
        }
    });
});

describe("runBackup records each run in the journal", () => {
    const fakeBin = join(tmp, "bin");
    const archiveDir = join(tmp, "archives");

    async function setupFakeMongodump(exitCode: number): Promise<Record<string, string | undefined>> {
        await mkdir(fakeBin, { recursive: true });
        const script = `#!/bin/bash
for a in "$@"; do
  case "$a" in
    --archive=*) f="\${a#--archive=}"; if [ ${exitCode} -eq 0 ]; then printf 'fake archive' > "$f"; fi;;
  esac
done
exit ${exitCode}
`;
        const file = join(fakeBin, "mongodump");
        await writeFile(file, script);
        await chmod(file, 0o755);
        return { ...process.env, PATH: `${fakeBin}:${process.env.PATH}` };
    }

    it("success → one success row with the archive, its size and the pruned count", async () => {
        const env = await setupFakeMongodump(0);
        const path = dbPath();
        const config = defaultConfig();
        config.backup.enabled = true;
        config.backup.directory = archiveDir;
        config.backup.keep = 1;

        const first = await runBackup(config, { at: new Date(2026, 11, 1, 3, 0, 0), journalPath: path, env });
        expect(first.pruned).toEqual([]);
        const second = await runBackup(config, { at: new Date(2026, 11, 8, 3, 0, 0), journalPath: path, env });
        expect(second.pruned).toHaveLength(1);

        const rows = await listBackupRuns({ path });
        expect(rows).toHaveLength(2);
        expect(rows.every((r) => r.status === "success")).toBe(true);
        expect(rows[0]!.archive).toBe(second.archive);
        expect(rows[0]!.bytes).toBeGreaterThan(0);
        expect(rows[0]!.pruned).toBe(1);
        expect(rows[1]!.pruned).toBe(0);
    });

    it("failure → one error row, no archive written, the previous archive is kept", async () => {
        const env = await setupFakeMongodump(1);
        const path = dbPath();
        const config = defaultConfig();
        config.backup.enabled = true;
        config.backup.directory = archiveDir;
        config.backup.keep = 1;

        const before = (await listBackupRuns({ path: dbPath() })).length;
        expect(before).toBe(0);

        try {
            await runBackup(config, { at: new Date(2026, 11, 15, 3, 0, 0), journalPath: path, env });
            throw new Error("should have thrown");
        } catch (err: any) {
            expect(err.code).toBe("BACKUP_FAILED");
        }

        const rows = await listBackupRuns({ path });
        expect(rows).toHaveLength(1);
        expect(rows[0]!.status).toBe("error");
        expect(rows[0]!.error).toContain("mongodump failed (exit 1)");
        expect(rows[0]!.archive).toBeNull();
        expect(rows[0]!.pruned).toBe(0);

        const summary = await backupSummary({ path });
        expect(summary.failed).toBe(1);
        expect(summary.lastError).not.toBeNull();
    });

    it("`journal: false` skips the journal", async () => {
        const env = await setupFakeMongodump(0);
        const path = dbPath();
        const config = defaultConfig();
        config.backup.enabled = true;
        config.backup.directory = join(tmp, "archives-nojournal");
        config.backup.keep = 5;
        await runBackup(config, { at: new Date(2026, 11, 20, 3, 0, 0), journal: false, journalPath: path, env });
        expect(await listBackupRuns({ path })).toEqual([]);
    });
});
