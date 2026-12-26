import { detectPlatform, type Platform } from "./detect";
import type { MdbConfig } from "./config";

/**
 * `mdb doctor` — preflight checks before `mdb install` (or to diagnose a
 * broken server): OS supported, systemd as pid 1, apt available, sudo without
 * a password, port free, disk space, data directory, mongosh present.
 *
 * Every check is a plain `{id, title, status, detail}` — the commands run
 * through an injectable `exec` so the whole report is testable without root.
 */

export type DoctorStatus = "ok" | "warn" | "fail";
export type DoctorResult = { id: string; title: string; status: DoctorStatus; detail: string };

export type ExecResult = { code: number; out: string };
export type DoctorExec = (command: string) => Promise<ExecResult>;

/** Run a shell command and capture stdout+stderr. */
export async function execCapture(command: string): Promise<ExecResult> {
    const child = Bun.spawn(["bash", "-c", command], { stdout: "pipe", stderr: "pipe" });
    const [out, err] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
    const code = await child.exited;
    return { code, out: `${out}${err}`.trim() };
}

/** Below 1 GiB of free space on the data directory's filesystem → a warning. */
export const MIN_FREE_KB = 1024 * 1024;

export type DoctorOptions = {
    exec?: DoctorExec;
    /** A forced platform, or an Error when detection fails — defaults to detectPlatform(). */
    platform?: Platform | Error;
};

/** Run every check, in order. */
export async function runDoctor(config: MdbConfig, options: DoctorOptions = {}): Promise<DoctorResult[]> {
    const exec = options.exec ?? execCapture;
    const results: DoctorResult[] = [];

    // 1. OS — Debian / Ubuntu on amd64 / arm64
    try {
        const platform = options.platform ?? (await detectPlatform());
        if (platform instanceof Error) throw platform;
        results.push({
            id: "os",
            title: "Operating system",
            status: "ok",
            detail: `${platform.family} ${platform.codename} (${platform.arch})`,
        });
    } catch (err: any) {
        results.push({
            id: "os",
            title: "Operating system",
            status: "fail",
            detail: err?.message ?? String(err),
        });
    }

    // 2. systemd is PID 1
    {
        const { code, out } = await exec("ps -p 1 -o comm=");
        const pid1 = out.trim().split(/\s+/)[0] ?? "";
        if (code === 0 && pid1 === "systemd") {
            results.push({ id: "systemd", title: "systemd", status: "ok", detail: "systemd is PID 1" });
        } else {
            results.push({
                id: "systemd",
                title: "systemd",
                status: "fail",
                detail: `systemd is not PID 1${pid1 ? ` (got '${pid1}')` : ""} — mdb needs systemctl`,
            });
        }
    }

    // 3. apt-get available
    {
        const { code } = await exec("command -v apt-get > /dev/null 2>&1");
        results.push(
            code === 0
                ? { id: "apt", title: "apt-get", status: "ok", detail: "apt-get found" }
                : { id: "apt", title: "apt-get", status: "fail", detail: "apt-get not found — Debian/Ubuntu only" },
        );
    }

    // 4. sudo without a password
    {
        const { code } = await exec("sudo -n true");
        results.push(
            code === 0
                ? { id: "sudo", title: "sudo", status: "ok", detail: "passwordless sudo" }
                : { id: "sudo", title: "sudo", status: "warn", detail: "sudo will ask for a password" },
        );
    }

    // 5. the mongod port
    {
        const port = config.mongod.port;
        const { code } = await exec(`ss -ltnH 2>/dev/null | awk '{print $4}' | grep -qE '[:.]${port}$'`);
        if (code !== 0) {
            results.push({ id: "port", title: `Port ${port}`, status: "ok", detail: `port ${port} is free` });
        } else {
            // busy — is it our own mongod?
            const active = await exec(`systemctl is-active ${config.service.name} 2>/dev/null`);
            const ours = active.out.trim() === "active";
            results.push({
                id: "port",
                title: `Port ${port}`,
                status: ours ? "ok" : "warn",
                detail: ours
                    ? `port ${port} is used by the running ${config.service.name} service`
                    : `port ${port} is already in use by another process`,
            });
        }
    }

    // 6. free disk space next to the data directory
    {
        const dbpath = config.mongod.dbPath;
        const { code, out } = await exec(`(df -Pk '${dbpath}' 2>/dev/null || df -Pk /) | tail -1`);
        const lastLine = out.trim().split("\n").pop() ?? "";
        const fields = lastLine.trim().split(/\s+/);
        const availKb = code === 0 && fields.length >= 4 ? Number(fields[3]) : NaN;
        if (!Number.isFinite(availKb)) {
            results.push({ id: "disk", title: "Disk space", status: "warn", detail: "could not read the free space of the data directory" });
        } else {
            const gb = (availKb / 1024 / 1024).toFixed(1);
            results.push({
                id: "disk",
                title: "Disk space",
                status: availKb < MIN_FREE_KB ? "warn" : "ok",
                detail:
                    availKb < MIN_FREE_KB
                        ? `${gb} GiB free next to ${dbpath} — less than 1 GiB, MongoDB will run out of space`
                        : `${gb} GiB free next to ${dbpath}`,
            });
        }
    }

    // 7. the data directory
    {
        const dbpath = config.mongod.dbPath;
        const { code } = await exec(`test -d '${dbpath}'`);
        results.push(
            code === 0
                ? { id: "dbpath", title: "Data directory", status: "ok", detail: `${dbpath} exists` }
                : { id: "dbpath", title: "Data directory", status: "warn", detail: `${dbpath} does not exist yet — mdb install creates it` },
        );
    }

    // 8. mongosh
    {
        const { code, out } = await exec("command -v mongosh");
        results.push(
            code === 0
                ? { id: "mongosh", title: "mongosh", status: "ok", detail: out.trim() || "mongosh found" }
                : { id: "mongosh", title: "mongosh", status: "warn", detail: "mongosh not found — mdb install installs it" },
        );
    }

    return results;
}

/** `true` when no check failed (`warn` is not a failure). */
export function doctorOk(results: DoctorResult[]): boolean {
    return results.every((r) => r.status !== "fail");
}
