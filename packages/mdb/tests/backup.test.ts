import { describe, it, expect } from "bun:test";
import { defaultConfig } from "../lib/config";
import { MdbError } from "../lib/errors";
import { parseOsRelease, platformFrom } from "../lib/detect";
import { parseMongoVersion } from "../lib/versions";
import { installPlan, uninstallPlan } from "../lib/install";
import {
    BACKUP_SERVICE_PATH,
    BACKUP_TIMER,
    BACKUP_TIMER_PATH,
    backupArchiveName,
    backupDumpCommand,
    backupExecStart,
    backupInstallSteps,
    backupServiceUnit,
    backupTimerUnit,
    backupUninstallSteps,
    backupUri,
    isBackupArchive,
    parseBackupSchedule,
    parseBackupTime,
    selectExpiredArchives,
} from "../lib/backup";

const DEBIAN = platformFrom(parseOsRelease("ID=debian\nVERSION_CODENAME=bookworm\n"), "x64");

describe("backup schedule → systemd OnCalendar", () => {
    it("daily / weekly / monthly:first / monthly:last", () => {
        expect(parseBackupSchedule("daily", "03:00").onCalendar).toBe("*-*-* 03:00:00");
        expect(parseBackupSchedule("weekly:sun", "03:00").onCalendar).toBe("Sun *-*-* 03:00:00");
        expect(parseBackupSchedule("monthly:first", "03:00").onCalendar).toBe("*-*-01 03:00:00");
        expect(parseBackupSchedule("monthly:last", "03:00").onCalendar).toBe("*-*-~01 03:00:00");
    });

    it("accepts short and full weekday names, with or without `weekly:`", () => {
        for (const raw of ["weekly:sun", "weekly:sunday", "sun", "sunday", "SUNDAY"]) {
            const s = parseBackupSchedule(raw, "03:00");
            expect(s.kind).toBe("weekly");
            expect(s.weekday).toBe("Sun");
            expect(s.canonical).toBe("weekly:sun");
            expect(s.label).toBe("every Sunday at 03:00");
        }
        expect(parseBackupSchedule("weekly:mon").onCalendar).toBe("Mon *-*-* 03:00:00");
        expect(parseBackupSchedule("weekly:sat").onCalendar).toBe("Sat *-*-* 03:00:00");
    });

    it("carries the time of day into the OnCalendar", () => {
        expect(parseBackupSchedule("weekly:sun", "23:30").onCalendar).toBe("Sun *-*-* 23:30:00");
        expect(parseBackupSchedule("monthly:last", "01:05").onCalendar).toBe("*-*-~01 01:05:00");
    });

    it("`parseBackupTime` normalises and validates HH:MM", () => {
        expect(parseBackupTime("3:05")).toBe("03:05");
        expect(parseBackupTime("03:00")).toBe("03:00");
        expect(parseBackupTime("23:59")).toBe("23:59");
        for (const bad of ["24:00", "3", "03:60", "abc", ""]) {
            expect(() => parseBackupTime(bad)).toThrow(MdbError);
        }
    });

    it("refuses an unknown schedule", () => {
        try {
            parseBackupSchedule("weekly:someday");
            throw new Error("should have thrown");
        } catch (err: any) {
            expect(err.code).toBe("BACKUP_SCHEDULE_INVALID");
            expect(err.message).toContain("weekly:<day>");
        }
        expect(() => parseBackupSchedule("hourly")).toThrow(MdbError);
    });
});

describe("backup archive names and retention", () => {
    it("names the archive with a sortable timestamp; .gz only when compressed", () => {
        const at = new Date(2026, 11, 24, 3, 0, 0);
        expect(backupArchiveName(at, true)).toBe("mdb-2026-12-24_03-00-00.archive.gz");
        expect(backupArchiveName(at, false)).toBe("mdb-2026-12-24_03-00-00.archive");
        expect(isBackupArchive("mdb-2026-12-24_03-00-00.archive.gz")).toBe(true);
        expect(isBackupArchive("mdb-2026-12-24_03-00-00.archive")).toBe(true);
        expect(isBackupArchive("something-else.archive.gz")).toBe(false);
    });

    it("keeps the newest N archives and returns the older ones (newest first)", () => {
        const names = [
            "mdb-2026-12-01_03-00-00.archive.gz",
            "mdb-2026-12-08_03-00-00.archive.gz",
            "mdb-2026-12-15_03-00-00.archive.gz",
            "mdb-2026-12-22_03-00-00.archive.gz",
            "mdb-2026-12-24_03-00-00.archive.gz",
        ];
        // keep 5 of 5 → nothing to prune
        expect(selectExpiredArchives(names, 5)).toEqual([]);
        // after a 6th backup, the oldest goes
        const withNew = [...names, "mdb-2026-12-25_03-00-00.archive.gz"];
        expect(selectExpiredArchives(withNew, 5)).toEqual(["mdb-2026-12-01_03-00-00.archive.gz"]);
        // keep 2 → the 3 oldest go, newest first
        expect(selectExpiredArchives(names, 2)).toEqual([
            "mdb-2026-12-15_03-00-00.archive.gz",
            "mdb-2026-12-08_03-00-00.archive.gz",
            "mdb-2026-12-01_03-00-00.archive.gz",
        ]);
    });

    it("never touches a file that is not an mdb archive", () => {
        const names = ["mdb-2026-12-01_03-00-00.archive.gz", "README.txt", "other.archive.gz"];
        expect(selectExpiredArchives(names, 1)).toEqual([]);
        expect(selectExpiredArchives([...names, "mdb-2026-12-02_03-00-00.archive.gz"], 1)).toEqual([
            "mdb-2026-12-01_03-00-00.archive.gz",
        ]);
    });
});

describe("backup command", () => {
    it("mongodump --archive, gzipped, without auth", () => {
        const config = defaultConfig();
        const cmd = backupDumpCommand(config, "/var/backups/mdb/mdb-2026-12-24_03-00-00.archive.gz", {});
        expect(cmd).toBe(
            "mongodump --uri='mongodb://127.0.0.1:27017' --archive='/var/backups/mdb/mdb-2026-12-24_03-00-00.archive.gz' --gzip",
        );
    });

    it("`compress: false` drops --gzip", () => {
        const config = defaultConfig();
        config.backup.compress = false;
        expect(backupDumpCommand(config, "/tmp/a.archive", {})).not.toContain("--gzip");
    });

    it("adds the admin credentials (authSource) when auth is enabled", () => {
        const config = defaultConfig();
        config.auth.enabled = true;
        config.auth.username = "root";
        config.auth.password = "s3cret";
        expect(backupUri(config, {})).toBe("mongodb://root:s3cret@127.0.0.1:27017/?authSource=admin");
        config.mongod.port = 27018;
        expect(backupUri(config, {})).toContain("127.0.0.1:27018");
    });

    it("falls back to MDB_ADMIN_PASSWORD when auth.password is empty", () => {
        const config = defaultConfig();
        config.auth.enabled = true;
        config.auth.password = "";
        expect(backupUri(config, { MDB_ADMIN_PASSWORD: "envpass" })).toContain(":envpass@");
        try {
            backupUri(config, {});
            throw new Error("should have thrown");
        } catch (err: any) {
            expect(err.code).toBe("BACKUP_NO_PASSWORD");
        }
    });

    it("connects to 127.0.0.1 when the server binds 0.0.0.0 or a list", () => {
        const config = defaultConfig();
        config.mongod.bind_ip = "0.0.0.0";
        expect(backupUri(config, {})).toBe("mongodb://127.0.0.1:27017");
        config.mongod.bind_ip = "10.0.0.5,127.0.0.1";
        expect(backupUri(config, {})).toBe("mongodb://10.0.0.5:27017");
    });
});

describe("backup systemd units", () => {
    it("timer unit: OnCalendar from the schedule, Persistent=true, the service unit", () => {
        const config = defaultConfig();
        config.backup.enabled = true;
        config.backup.schedule = "weekly:sun";
        config.backup.time = "03:00";
        const unit = backupTimerUnit(config);
        expect(unit).toContain("[Timer]");
        expect(unit).toContain("OnCalendar=Sun *-*-* 03:00:00");
        expect(unit).toContain("Persistent=true");
        expect(unit).toContain(`Unit=${BACKUP_TIMER.replace(".timer", ".service")}`);
        expect(unit).toContain("WantedBy=timers.target");
    });

    it("timer unit for monthly:last → *-*-~01", () => {
        const config = defaultConfig();
        config.backup.schedule = "monthly:last";
        config.backup.time = "02:15";
        expect(backupTimerUnit(config)).toContain("OnCalendar=*-*-~01 02:15:00");
    });

    it("service unit: oneshot, runs `mdb backup run`, optional env file", () => {
        const config = defaultConfig();
        const unit = backupServiceUnit(config);
        expect(unit).toContain("Type=oneshot");
        expect(unit).toContain("ExecStart=mdb backup run");
        expect(unit).toContain("EnvironmentFile=-/etc/mdb/backup.env");
        expect(unit).toContain("After=network.target mongod.service");
    });

    it("`backupExecStart` uses the bun runtime for a .ts script, the resolved binary otherwise", () => {
        expect(backupExecStart(["bun", "/opt/app/bin/mdb.ts"], "/usr/local/bin/bun")).toBe(
            "/usr/local/bin/bun /opt/app/bin/mdb.ts backup run",
        );
        expect(backupExecStart(["node", "/usr/local/bin/mdb"], "/usr/local/bin/bun")).toBe(
            "/usr/local/bin/mdb backup run",
        );
    });
});

describe("backup install + uninstall steps", () => {
    it("backupInstallSteps: directory, both units, enable the timer", () => {
        const config = defaultConfig();
        config.backup.enabled = true;
        config.backup.schedule = "weekly:sun";
        const steps = backupInstallSteps(config, "/usr/local/bin/mdb backup run");
        expect(steps.map((s) => s.id)).toEqual(["backup-dir", "backup-units", "backup-timer"]);

        expect(steps[0]!.command).toBe("sudo mkdir -p '/var/backups/mdb' && sudo chmod 700 '/var/backups/mdb'");
        expect(steps[1]!.command).toContain(`sudo tee ${BACKUP_SERVICE_PATH} > /dev/null <<'EOF'`);
        expect(steps[1]!.command).toContain(`sudo tee ${BACKUP_TIMER_PATH} > /dev/null <<'EOF'`);
        expect(steps[1]!.command).toContain("ExecStart=/usr/local/bin/mdb backup run");
        expect(steps[1]!.command).toContain("OnCalendar=Sun *-*-* 03:00:00");
        expect(steps[2]!.command).toBe("sudo systemctl daemon-reload && sudo systemctl enable --now mdb-backup.timer");
    });

    it("backupUninstallSteps: disable the timer, remove the units (archives untouched)", () => {
        const steps = backupUninstallSteps();
        expect(steps.map((s) => s.id)).toEqual(["backup-timer-off", "backup-units-rm"]);
        expect(steps[0]!.command).toContain(`systemctl disable --now ${BACKUP_TIMER}`);
        expect(steps[1]!.command).toContain(`rm -f ${BACKUP_SERVICE_PATH} ${BACKUP_TIMER_PATH}`);
        expect(steps[1]!.command).not.toContain("backups");
    });

    it("`installPlan` adds the backup steps only when backup.enabled", () => {
        const off = installPlan({ platform: DEBIAN, version: parseMongoVersion("8") });
        expect(off.map((s) => s.id)).not.toContain("backup-dir");

        const config = defaultConfig();
        config.backup.enabled = true;
        const plan = installPlan({ platform: DEBIAN, version: parseMongoVersion("8"), config });
        expect(plan.map((s) => s.id).slice(-3)).toEqual(["backup-dir", "backup-units", "backup-timer"]);
    });

    it("`uninstallPlan` tears the backup timer down first when backup.enabled", () => {
        const config = defaultConfig();
        config.backup.enabled = true;
        const plan = uninstallPlan({ version: parseMongoVersion("8"), config });
        expect(plan.map((s) => s.id).slice(0, 3)).toEqual(["backup-timer-off", "backup-units-rm", "stop"]);

        const noBackup = uninstallPlan({ version: parseMongoVersion("8") });
        expect(noBackup.map((s) => s.id)).not.toContain("backup-timer-off");
    });
});

describe("backup config — TOML section", () => {
    it("has sensible defaults: off, weekly Sunday 03:00, keep 5", () => {
        const config = defaultConfig();
        expect(config.backup).toEqual({
            enabled: false,
            schedule: "weekly:sun",
            time: "03:00",
            directory: "/var/backups/mdb",
            keep: 5,
            compress: true,
            hot: false,
            host: "",
            port: 0,
            username: "",
            password: "",
            authDb: "",
            destination: [],
        });
    });

    it("round-trips through JSON and validates schedule / keep / directory", async () => {
        const { formatConfig, parseConfig, setConfigValue } = await import("../lib/config");
        const config = defaultConfig();
        setConfigValue(config, "backup.enabled", "true");
        setConfigValue(config, "backup.schedule", "monthly:last");
        setConfigValue(config, "backup.time", "02:30");
        setConfigValue(config, "backup.keep", "12");
        setConfigValue(config, "backup.directory", "/srv/backups/mdb/");

        const text = formatConfig(config);
        const parsed = JSON.parse(text);
        expect(parsed.backup.schedule).toBe("monthly:last");
        expect(parsed.backup.keep).toBe(12);
        expect(parsed.backup.directory).toBe("/srv/backups/mdb");
        expect(parseConfig(text).backup).toEqual(config.backup);

        expect(() => setConfigValue(config, "backup.schedule", "yearly")).toThrow(MdbError);
        expect(() => setConfigValue(config, "backup.keep", "0")).toThrow(/between 1 and 10000/);
        expect(() => setConfigValue(config, "backup.directory", "relative/path")).toThrow(/absolute path/);
        expect(() => setConfigValue(config, "backup.directory", "/var/backups; rm -rf /")).toThrow(/absolute path/);
        expect(() => setConfigValue(config, "backup.time", "25:00")).toThrow(MdbError);
    });

    it("a weekly day alias is normalised when written back", async () => {
        const { setConfigValue } = await import("../lib/config");
        const config = defaultConfig();
        setConfigValue(config, "backup.schedule", "sunday");
        expect(config.backup.schedule).toBe("weekly:sun");
    });
});

describe("backup credentials — a dedicated backup user when auth is enabled", () => {
    it("uses backup.username / backup.password when set, with backup.authDb", async () => {
        const { backupCredentials } = await import("../lib/backup");
        const config = defaultConfig();
        config.auth.enabled = true;
        config.auth.username = "root";
        config.auth.password = "adminpass";
        config.backup.username = "mdb_backup";
        config.backup.password = "backuppass";

        expect(backupCredentials(config, {})).toEqual({
            username: "mdb_backup",
            password: "backuppass",
            authDb: "admin",
            dedicated: true,
        });
        expect(backupUri(config, {})).toBe("mongodb://mdb_backup:backuppass@127.0.0.1:27017/?authSource=admin");

        config.backup.authDb = "ops";
        expect(backupUri(config, {})).toContain("?authSource=ops");
    });

    it("falls back to the admin account when backup.username is empty", async () => {
        const { backupCredentials } = await import("../lib/backup");
        const config = defaultConfig();
        config.auth.enabled = true;
        config.auth.username = "root";
        config.auth.password = "adminpass";
        expect(backupCredentials(config, {})).toEqual({
            username: "root",
            password: "adminpass",
            authDb: "admin",
            dedicated: false,
        });
    });

    it("a dedicated user reads MDB_BACKUP_PASSWORD, never auth.password", async () => {
        const { backupCredentials } = await import("../lib/backup");
        const config = defaultConfig();
        config.auth.enabled = true;
        config.auth.password = "adminpass";
        config.backup.username = "mdb_backup";
        config.backup.password = "";

        expect(backupCredentials(config, { MDB_BACKUP_PASSWORD: "envbackup" }).password).toBe("envbackup");
        expect(() => backupCredentials(config, {})).toThrow(/backup password/);
    });

    it("`mongodump` uses the dedicated user in the URI", () => {
        const config = defaultConfig();
        config.auth.enabled = true;
        config.backup.username = "mdb_backup";
        config.backup.password = "backuppass";
        const cmd = backupDumpCommand(config, "/tmp/a.archive.gz", {});
        expect(cmd).toContain("mongodb://mdb_backup:backuppass@127.0.0.1:27017/?authSource=admin");
    });

    it("`restoreCommand` uses the same dedicated credentials", async () => {
        const { restoreCommand } = await import("../lib/backup");
        const config = defaultConfig();
        config.auth.enabled = true;
        config.backup.username = "mdb_backup";
        config.backup.password = "backuppass";
        expect(restoreCommand(config, "/tmp/a.archive.gz", {}, {})).toContain(
            "--uri='mongodb://mdb_backup:backuppass@127.0.0.1:27017/?authSource=admin'",
        );
    });

    it("`createBackupUserCommand` creates the user with roles backup + restore", async () => {
        const { createBackupUserCommand } = await import("../lib/backup");
        const config = defaultConfig();
        config.backup.username = "mdb_backup";
        config.backup.password = "backuppass";
        const cmd = createBackupUserCommand(config);
        expect(cmd.startsWith("mongosh --quiet --host 127.0.0.1 --port 27017 --eval '")).toBe(true);
        expect(cmd).toContain('user: "mdb_backup"');
        expect(cmd).toContain('pwd: "backuppass"');
        expect(cmd).toContain('{role: "backup", db: "admin"}');
        expect(cmd).toContain('{role: "restore", db: "admin"}');
        expect(cmd).toContain('db.getSiblingDB("admin")');

        config.backup.password = "";
        expect(createBackupUserCommand(config)).toContain("process.env.MDB_BACKUP_PASSWORD");
    });

    it("the install plan creates the backup user during the auth bootstrap, before authorization is enabled", async () => {
        const { installPlan } = await import("../lib/install");
        const config = defaultConfig();
        config.auth.enabled = true;
        config.mongod.authorization = "enabled";
        config.backup.enabled = true;
        config.backup.username = "mdb_backup";
        config.backup.password = "backuppass";

        const plan = installPlan({ platform: DEBIAN, version: parseMongoVersion("8"), config });
        const ids = plan.map((s) => s.id);
        const iAdmin = ids.indexOf("admin-user");
        const iBackup = ids.indexOf("backup-user");
        const iConfAuth = ids.indexOf("mongod-conf-auth");
        expect(iAdmin).toBeGreaterThan(-1);
        expect(iBackup).toBeGreaterThan(iAdmin);
        expect(iBackup).toBeLessThan(iConfAuth);
        expect(plan[iBackup]!.command).toContain('createUser({user: "mdb_backup"');
        expect(plan[iBackup]!.command).toContain('role: "backup"');
    });

    it("no backup-user step when the backup user is the admin or auth is disabled", async () => {
        const { installPlan } = await import("../lib/install");
        const withSame = defaultConfig();
        withSame.auth.enabled = true;
        withSame.backup.enabled = true;
        withSame.backup.username = withSame.auth.username;
        expect(installPlan({ platform: DEBIAN, version: parseMongoVersion("8"), config: withSame }).map((s) => s.id)).not.toContain("backup-user");

        const noAuth = defaultConfig();
        noAuth.backup.enabled = true;
        noAuth.backup.username = "mdb_backup";
        expect(installPlan({ platform: DEBIAN, version: parseMongoVersion("8"), config: noAuth }).map((s) => s.id)).not.toContain("backup-user");
    });
});

describe("backup target — an external server via [backup] host / port", () => {
    it("defaults to this host on mongod.port", async () => {
        const { backupTarget } = await import("../lib/backup");
        const config = defaultConfig();
        expect(backupTarget(config)).toEqual({ host: "127.0.0.1", port: 27017, external: false });
        config.mongod.bind_ip = "0.0.0.0";
        expect(backupTarget(config).host).toBe("127.0.0.1");
        config.mongod.bind_ip = "10.0.0.5";
        expect(backupTarget(config).host).toBe("10.0.0.5");
    });

    it("`host` + `port` override the target; `port` alone keeps this host", async () => {
        const { backupTarget, backupUri } = await import("../lib/backup");
        const config = defaultConfig();
        config.backup.host = "db.example.com";
        config.backup.port = 27018;
        expect(backupTarget(config)).toEqual({ host: "db.example.com", port: 27018, external: true });
        expect(backupUri(config, { MDB_BACKUP_PASSWORD: "p" })).toBe(
            "mongodb://mdb_admin:p@db.example.com:27018/?authSource=admin",
        );

        config.backup.host = "";
        expect(backupTarget(config)).toEqual({ host: "127.0.0.1", port: 27018, external: false });
        expect(backupUri(config, {})).toBe("mongodb://127.0.0.1:27018");
    });

    it("an external target always carries credentials, even with local auth disabled", async () => {
        const { backupUri } = await import("../lib/backup");
        const config = defaultConfig();
        config.auth.enabled = false;
        config.backup.host = "db.example.com";
        config.backup.username = "mdb_backup";
        config.backup.password = "backuppass";
        expect(backupUri(config, {})).toBe("mongodb://mdb_backup:backuppass@db.example.com:27017/?authSource=admin");
    });

    it("an external target without any username is refused", async () => {
        const { backupUri } = await import("../lib/backup");
        const config = defaultConfig();
        config.backup.host = "db.example.com";
        config.auth.username = "";
        try {
            backupUri(config, {});
            throw new Error("should have thrown");
        } catch (err: any) {
            expect(err.code).toBe("BACKUP_NO_USERNAME");
            expect(err.message).toContain("external server");
        }
    });

    it("an IPv6 host is bracketed in the URI", async () => {
        const { backupUri } = await import("../lib/backup");
        const config = defaultConfig();
        config.backup.host = "2001:db8::10";
        config.backup.port = 27017;
        expect(backupUri(config, { MDB_BACKUP_PASSWORD: "p" })).toContain("@[2001:db8::10]:27017/?authSource=admin");
    });

    it("mongodump and mongorestore both target the external host", async () => {
        const { backupDumpCommand, restoreCommand } = await import("../lib/backup");
        const config = defaultConfig();
        config.backup.host = "db.example.com";
        config.backup.port = 27018;
        config.backup.username = "mdb_backup";
        config.backup.password = "backuppass";
        const env = {};
        expect(backupDumpCommand(config, "/tmp/a.archive.gz", env)).toContain("db.example.com:27018");
        expect(restoreCommand(config, "/tmp/a.archive.gz", {}, env)).toContain("db.example.com:27018");
    });

    it("config validates `backup.host` (no shell metacharacter) and `backup.port` (0..65535)", async () => {
        const { setConfigValue } = await import("../lib/config");
        const config = defaultConfig();
        setConfigValue(config, "backup.host", "db.example.com");
        expect(config.backup.host).toBe("db.example.com");
        setConfigValue(config, "backup.host", "10.0.0.7");
        expect(config.backup.host).toBe("10.0.0.7");
        setConfigValue(config, "backup.host", "");
        expect(config.backup.host).toBe("");
        setConfigValue(config, "backup.port", "27018");
        expect(config.backup.port).toBe(27018);
        setConfigValue(config, "backup.port", "0");
        expect(config.backup.port).toBe(0);

        expect(() => setConfigValue(config, "backup.host", "db; rm -rf /")).toThrow(/host name or IP/);
        expect(() => setConfigValue(config, "backup.host", "http://x")).toThrow(/host name or IP/);
        expect(() => setConfigValue(config, "backup.port", "70000")).toThrow(/between 0 and 65535/);
        expect(() => setConfigValue(config, "backup.port", "-1")).toThrow(/between 0 and 65535/);
    });

    it("round-trips host/port through JSON", async () => {
        const { formatConfig, parseConfig, setConfigValue } = await import("../lib/config");
        const config = defaultConfig();
        setConfigValue(config, "backup.host", "db.example.com");
        setConfigValue(config, "backup.port", "27018");
        const text = formatConfig(config);
        expect(JSON.parse(text).backup.host).toBe("db.example.com");
        expect(JSON.parse(text).backup.port).toBe(27018);
        expect(parseConfig(text).backup).toEqual(config.backup);
    });
});
