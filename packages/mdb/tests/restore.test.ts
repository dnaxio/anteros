import { afterAll, describe, it, expect } from "bun:test";
import { mkdtemp, rm, mkdir, writeFile, chmod } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultConfig } from "../lib/config";
import { MdbError } from "../lib/errors";
import { restoreBackup, restoreCommand, assertNamespacePattern, resolveArchivePath } from "../lib/backup";
import { listRestoreRuns, recordRestoreRun } from "../lib/journal";

const tmp = await mkdtemp(join(tmpdir(), "mdb-restore-"));
afterAll(async () => {
    await rm(tmp, { recursive: true, force: true });
});

const archive = "/var/backups/mdb/mdb-2026-12-24_03-00-00.archive.gz";

describe("mongorestore command", () => {
    it("restores a .gz archive with --gzip and --drop by default", () => {
        const cmd = restoreCommand(defaultConfig(), archive, {}, {});
        expect(cmd).toBe(
            "mongorestore --uri='mongodb://127.0.0.1:27017' --archive='/var/backups/mdb/mdb-2026-12-24_03-00-00.archive.gz' --gzip --drop",
        );
    });

    it("no --gzip for an uncompressed archive", () => {
        const cmd = restoreCommand(defaultConfig(), "/var/backups/mdb/mdb-2026-12-24_03-00-00.archive", {}, {});
        expect(cmd).not.toContain("--gzip");
        expect(cmd).toContain("--drop");
    });

    it("`drop: false` leaves existing collections alone (no --drop)", () => {
        const cmd = restoreCommand(defaultConfig(), archive, { drop: false }, {});
        expect(cmd).not.toContain("--drop");
    });

    it("adds one --nsInclude / --nsExclude per pattern", () => {
        const cmd = restoreCommand(
            defaultConfig(),
            archive,
            { nsInclude: ["app.users", "app.orders"], nsExclude: ["app.logs"] },
            {},
        );
        expect(cmd).toContain("--nsInclude='app.users'");
        expect(cmd).toContain("--nsInclude='app.orders'");
        expect(cmd).toContain("--nsExclude='app.logs'");
    });

    it("`dryRun` adds --dryRun", () => {
        expect(restoreCommand(defaultConfig(), archive, { dryRun: true }, {})).toContain("--dryRun");
    });

    it("connects with the admin credentials when auth is enabled", () => {
        const config = defaultConfig();
        config.auth.enabled = true;
        config.auth.username = "root";
        config.auth.password = "s3cret";
        expect(restoreCommand(config, archive, {}, {})).toContain(
            "--uri='mongodb://root:s3cret@127.0.0.1:27017/?authSource=admin'",
        );
    });

    it("a bare archive name is looked up in backup.directory", () => {
        const config = defaultConfig();
        expect(resolveArchivePath(config, "mdb-2026-12-24_03-00-00.archive.gz")).toBe(
            "/var/backups/mdb/mdb-2026-12-24_03-00-00.archive.gz",
        );
        expect(resolveArchivePath(config, "/other/place.archive.gz")).toBe("/other/place.archive.gz");
        expect(() => resolveArchivePath(config, "")).toThrow(MdbError);
    });

    it("validates the namespace patterns (no shell metacharacter passes)", () => {
        expect(assertNamespacePattern("nsInclude", "app.users")).toBe("app.users");
        expect(assertNamespacePattern("nsInclude", "app.*")).toBe("app.*");
        for (const bad of ["users", "app.users; rm -rf /", "app.us ers", ""]) {
            expect(() => assertNamespacePattern("nsInclude", bad)).toThrow(MdbError);
        }
        expect(() => restoreCommand(defaultConfig(), archive, { nsInclude: ["app.users; id"] }, {})).toThrow(
            /Invalid nsInclude/,
        );
    });
});

describe("restoreBackup — runs mongorestore and journals the restore", () => {
    const bin = join(tmp, "bin");

    async function setupFakeMongorestore(exitCode: number): Promise<Record<string, string | undefined>> {
        await mkdir(bin, { recursive: true });
        const file = join(bin, "mongorestore");
        await writeFile(file, `#!/bin/bash\necho "fake mongorestore $@" >> "${join(tmp, "calls.log")}"\nexit ${exitCode}\n`);
        await chmod(file, 0o755);
        return { ...process.env, PATH: `${bin}:${process.env.PATH}` };
    }

    async function makeArchive(name: string): Promise<string> {
        const dir = join(tmp, "archives");
        await mkdir(dir, { recursive: true });
        const file = join(dir, name);
        await writeFile(file, "fake archive");
        return file;
    }

    it("refuses an archive that does not exist", async () => {
        try {
            await restoreBackup(defaultConfig(), "/nowhere/mdb-2026-12-24_03-00-00.archive.gz");
            throw new Error("should have thrown");
        } catch (err: any) {
            expect(err.code).toBe("BACKUP_ARCHIVE_NOT_FOUND");
        }
    });

    it("success → exit 0, the archive is passed to mongorestore, a success row is journaled", async () => {
        const env = await setupFakeMongorestore(0);
        const file = await makeArchive("mdb-2026-12-24_03-00-00.archive.gz");
        const journalFile = join(tmp, "restore-journal-1.duckdb");
        const config = defaultConfig();
        config.backup.directory = join(tmp, "archives");

        const result = await restoreBackup(config, file, { env, journalPath: journalFile });
        expect(result.restored).toBe(true);
        expect(result.archive).toBe(file);

        const rows = await listRestoreRuns({ path: journalFile });
        expect(rows).toHaveLength(1);
        expect(rows[0]!.status).toBe("success");
        expect(rows[0]!.archive).toBe(file);
        expect(rows[0]!.error).toBeNull();

        const calls = await Bun.file(join(tmp, "calls.log")).text();
        expect(calls).toContain(`--archive=${file}`);
        expect(calls).toContain("--gzip");
        expect(calls).toContain("--drop");
    });

    it("failure → RESTORE_FAILED and an error row in the journal", async () => {
        const env = await setupFakeMongorestore(3);
        const file = await makeArchive("mdb-2026-12-25_03-00-00.archive.gz");
        const journalFile = join(tmp, "restore-journal-2.duckdb");
        const config = defaultConfig();
        config.backup.directory = join(tmp, "archives");

        try {
            await restoreBackup(config, file, { env, journalPath: journalFile });
            throw new Error("should have thrown");
        } catch (err: any) {
            expect(err.code).toBe("RESTORE_FAILED");
            expect(err.message).toContain("exit 3");
        }

        const rows = await listRestoreRuns({ path: journalFile });
        expect(rows).toHaveLength(1);
        expect(rows[0]!.status).toBe("error");
        expect(rows[0]!.error).toContain("mongorestore failed (exit 3)");
    });

    it("`dryRun` passes --dryRun and writes no journal row", async () => {
        const env = await setupFakeMongorestore(0);
        const file = await makeArchive("mdb-2026-12-26_03-00-00.archive.gz");
        const journalFile = join(tmp, "restore-journal-3.duckdb");
        const config = defaultConfig();

        const result = await restoreBackup(config, file, { env, journalPath: journalFile, dryRun: true });
        expect(result).toEqual({ archive: file, dryRun: true, restored: false });
        expect(await listRestoreRuns({ path: journalFile })).toEqual([]);
    });

    it("journal stores restores separately from backups (newest first)", async () => {
        const path = join(tmp, "restore-journal-4.duckdb");
        await recordRestoreRun(
            { startedAt: "2026-12-24T01:00:00.000Z", finishedAt: "2026-12-24T01:00:01.000Z", status: "success", archive: "/a.archive.gz", durationMs: 1000, error: null },
            { path },
        );
        await recordRestoreRun(
            { startedAt: "2026-12-24T02:00:00.000Z", finishedAt: "2026-12-24T02:00:02.000Z", status: "error", archive: "/b.archive.gz", durationMs: 2000, error: "mongorestore failed (exit 1)" },
            { path },
        );
        const rows = await listRestoreRuns({ path, limit: 10 });
        expect(rows.map((r) => r.archive)).toEqual(["/b.archive.gz", "/a.archive.gz"]);
        expect(rows[0]!.error).toBe("mongorestore failed (exit 1)");
        expect(rows[1]!.durationMs).toBe(1000);
    });
});

describe("hot backup restore (.tar)", () => {
    async function makeArchive(name: string): Promise<string> {
        const dir = join(tmp, "archives");
        await mkdir(dir, { recursive: true });
        const file = join(dir, name);
        await writeFile(file, "fake tar");
        return file;
    }

    it("isHotArchive only matches .tar", async () => {
        const { isHotArchive } = await import("../lib/backup");
        expect(isHotArchive("/var/backups/mdb/mdb-2026-12-24_03-00-00.tar")).toBe(true);
        expect(isHotArchive("/var/backups/mdb/mdb-2026-12-24_03-00-00.TAR")).toBe(true);
        expect(isHotArchive("/var/backups/mdb/mdb-2026-12-24_03-00-00.archive.gz")).toBe(false);
        expect(isHotArchive("/var/backups/mdb/mdb-2026-12-24_03-00-00.archive")).toBe(false);
    });

    it("hotRestorePlan: verify → stop → clean → extract → chown → start", async () => {
        const { hotRestorePlan } = await import("../lib/backup");
        const config = defaultConfig();
        config.mongod.dbPath = "/var/lib/mongodb";
        config.service.name = "mongod";
        const file = "/var/backups/mdb/mdb-2026-12-24_03-00-00.tar";
        const plan = hotRestorePlan(config, file);

        expect(plan.map((s) => s.id)).toEqual([
            "restore-verify",
            "restore-stop",
            "restore-clean",
            "restore-extract",
            "restore-chown",
            "restore-start",
        ]);
        const byId = Object.fromEntries(plan.map((s) => [s.id, s.command]));
        expect(byId["restore-verify"]).toBe(`tar -tf '${file}' > /dev/null`);
        expect(byId["restore-stop"]).toBe("sudo systemctl stop mongod");
        expect(byId["restore-clean"]).toBe("sudo find '/var/lib/mongodb' -mindepth 1 -delete");
        expect(byId["restore-extract"]).toBe(`sudo tar -xf '${file}' -C '/var/lib/mongodb'`);
        expect(byId["restore-chown"]).toBe("sudo chown -R mongodb:mongodb '/var/lib/mongodb'");
        expect(byId["restore-start"]).toBe("sudo systemctl start mongod");
    });

    it("runHotRestore --dry-run only checks the archive", async () => {
        const { runHotRestore } = await import("../lib/backup");
        const config = defaultConfig();
        const calls: string[] = [];
        const result = await runHotRestore(config, "/var/backups/mdb/x.tar", {
            dryRun: true,
            run: async (command) => {
                calls.push(command);
                return 0;
            },
        });
        expect(result.ok).toBe(true);
        expect(calls).toEqual(["tar -tf '/var/backups/mdb/x.tar' > /dev/null"]);
    });

    it("runHotRestore runs every step in order", async () => {
        const { runHotRestore } = await import("../lib/backup");
        const config = defaultConfig();
        const calls: string[] = [];
        const result = await runHotRestore(config, "/tmp/x.tar", {
            run: async (command) => {
                calls.push(command);
                return 0;
            },
        });
        expect(result.ok).toBe(true);
        expect(calls).toHaveLength(6);
        expect(calls[1]).toContain("systemctl stop");
        expect(calls[5]).toContain("systemctl start");
    });

    it("a step failing after the stop restarts the service and reports the step", async () => {
        const { runHotRestore } = await import("../lib/backup");
        const config = defaultConfig();
        const calls: string[] = [];
        let extractFailed = false;
        const result = await runHotRestore(config, "/tmp/x.tar", {
            run: async (command) => {
                calls.push(command);
                if (command.includes("tar -xf") && !extractFailed) {
                    extractFailed = true;
                    return 2;
                }
                return 0;
            },
        });
        expect(result.ok).toBe(false);
        expect(result.error).toBe("step 'restore-extract' failed (exit 2)");
        expect(calls[calls.length - 1]).toBe("sudo systemctl start mongod");
    });

    it("restoreBackup on a .tar runs the hot restore and journals a restore row", async () => {
        const { restoreBackup } = await import("../lib/backup");
        const file = await makeArchive("mdb-2026-12-27_03-00-00.tar");
        const journalFile = join(tmp, "restore-journal-tar.duckdb");
        const config = defaultConfig();
        const calls: string[] = [];

        const result = await restoreBackup(config, file, {
            journalPath: journalFile,
            run: async (command) => {
                calls.push(command);
                return 0;
            },
        });
        expect(result.restored).toBe(true);
        expect(calls.some((c) => c.includes("mongorestore"))).toBe(false);
        expect(calls.some((c) => c.includes("tar -xf"))).toBe(true);

        const rows = await listRestoreRuns({ path: journalFile });
        expect(rows).toHaveLength(1);
        expect(rows[0]!.status).toBe("success");
        expect(rows[0]!.archive).toBe(file);
    });

    it("a failed hot restore journals an error row and throws RESTORE_FAILED", async () => {
        const { restoreBackup } = await import("../lib/backup");
        const file = await makeArchive("mdb-2026-12-28_03-00-00.tar");
        const journalFile = join(tmp, "restore-journal-tar-err.duckdb");
        const config = defaultConfig();

        try {
            await restoreBackup(config, file, {
                journalPath: journalFile,
                run: async (command) => (command.includes("tar -xf") ? 2 : 0),
            });
            throw new Error("should have thrown");
        } catch (err: any) {
            expect(err.code).toBe("RESTORE_FAILED");
            expect(err.message).toContain("step 'restore-extract' failed (exit 2)");
        }

        const rows = await listRestoreRuns({ path: journalFile });
        expect(rows).toHaveLength(1);
        expect(rows[0]!.status).toBe("error");
        expect(rows[0]!.error).toContain("restore-extract");
    });

    it("restoreBackup refuses --no-drop / --ns-include on a .tar", async () => {
        const { restoreBackup } = await import("../lib/backup");
        const file = await makeArchive("mdb-2026-12-29_03-00-00.tar");
        await expect(restoreBackup(defaultConfig(), file, { drop: false })).rejects.toThrow(/hot backup restores the whole/);
        await expect(restoreBackup(defaultConfig(), file, { nsInclude: ["app.users"] })).rejects.toThrow(/RESTORE_OPTION_UNSUPPORTED|hot backup restores the whole/);
    });
});
