import { shellQuote } from "./mongodConf";
import { MdbError } from "./errors";
import type { MdbConfig } from "./config";

/**
 * `mdb logs` — read the mongod log or the systemd journal of the unit.
 *
 *   mdb logs                 → sudo tail -n 200 /var/log/mongodb/mongod.log
 *   mdb logs --follow        → tail -f
 *   mdb logs --lines 50
 *   mdb logs --journal       → sudo journalctl -u mongod -n 200 --no-pager
 */

export const DEFAULT_LOG_LINES = 200;

export type LogsOptions = {
    lines?: number;
    follow?: boolean;
    journal?: boolean;
    /** `--since 1h` / `30m` / `2026-12-24 10:00` — journald only (`journalctl --since`). */
    since?: string;
    /** Only the lines matching this extended regex (`grep -E`). */
    grep?: string;
};

export function logsCommand(config: MdbConfig, options: LogsOptions = {}): string {
    const raw = options.lines ?? DEFAULT_LOG_LINES;
    if (!Number.isInteger(raw) || raw < 1 || raw > 1_000_000) {
        throw new MdbError(`lines must be a positive integer (got '${options.lines}')`, "CONFIG_INVALID");
    }
    const lines = raw;
    const follow = options.follow === true ? " -f" : "";
    const since = options.since?.trim() ? shellQuote(options.since.trim()) : "";
    const grep = options.grep?.trim() ?? "";
    if (options.grep !== undefined && !grep) {
        throw new MdbError("--grep needs a pattern (e.g. --grep error)", "CONFIG_INVALID");
    }

    let command: string;
    if (options.journal) {
        // journalctl accepts --since with its own time syntax ("1h ago", "2026-12-24 10:00")
        command = `sudo journalctl -u ${config.service.name} -n ${lines} --no-pager${follow}${since ? ` --since ${since}` : ""}`;
    } else {
        if (since) {
            throw new MdbError(
                "--since works on the systemd journal — add --journal (the log file has no timestamp filter)",
                "LOGS_SINCE_JOURNAL",
            );
        }
        command = `sudo tail -n ${lines}${follow} ${shellQuote(config.mongod.logPath)}`;
    }

    if (grep) {
        const buffered = follow ? " --line-buffered" : "";
        command = `${command} | grep${buffered} -E ${shellQuote(grep)}`;
    }
    return command;
}
