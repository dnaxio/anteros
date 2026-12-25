import { shellQuote } from "./mongodConf";
import type { MdbConfig } from "./config";

/**
 * `mdb shell` — open a `mongosh` on this server with the right host, port and
 * credentials (`auth.username` / `auth.db` when `auth.enabled`).
 *
 * The password is **not** put on the command line by default: mongosh prompts
 * for it interactively. `--password` (CLI) passes the configured password
 * (`auth.password`, `MDB_ADMIN_PASSWORD` or the OS secret store) instead.
 */

export type ShellOptions = {
    /** `--eval <js>` — one-shot command instead of an interactive shell. */
    eval?: string;
    /** Pass the configured password on the command line instead of prompting. */
    password?: string;
    /** Force a user (defaults to `auth.username` when auth is enabled). */
    username?: string;
    /** Authentication database (defaults to `auth.db`). */
    authDb?: string;
    /** Override host / port (defaults: this server). */
    host?: string;
    port?: number;
};

/** The host `mdb shell` connects to — `mongod.bind_ip` (0.0.0.0 → 127.0.0.1). */
export function shellHost(config: MdbConfig): string {
    const first = (config.mongod.bind_ip ?? "").split(",")[0]!.trim();
    const host = !first || first === "0.0.0.0" || first === "::" ? "127.0.0.1" : first;
    return host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
}

/**
 * The `mongosh` command.
 *
 *   mongosh --host 127.0.0.1 --port 27017 [--username mdb_admin --authenticationDatabase admin [--password '…']] [--eval '…']
 */
export function shellCommand(config: MdbConfig, options: ShellOptions = {}): string {
    const host = options.host ?? shellHost(config);
    const port = options.port ?? config.mongod.port;
    const args = ["mongosh", `--host ${host}`, `--port ${port}`];

    const username = options.username ?? (config.auth.enabled ? config.auth.username : "");
    if (username) {
        args.push(`--username ${shellQuote(username)}`);
        args.push(`--authenticationDatabase ${shellQuote(options.authDb ?? config.auth.db)}`);
        if (options.password) args.push(`--password ${shellQuote(options.password)}`);
    }

    if (options.eval !== undefined) args.push(`--eval ${shellQuote(options.eval)}`);
    return args.join(" ");
}

/**
 * The ping used by `mdb doctor`/`mdb status`: is the server actually answering?
 * `db.adminCommand({ping: 1})` on the admin database.
 *
 * `timeoutSeconds` wraps the call in `timeout N` — a hung connection is then a
 * failure instead of an endless wait.
 */
export function pingCommand(config: MdbConfig, options: ShellOptions & { timeoutSeconds?: number } = {}): string {
    const { timeoutSeconds, ...shell } = options;
    const command = shellCommand(config, { ...shell, eval: "db.getSiblingDB('admin').runCommand({ping: 1}).ok" });
    return timeoutSeconds ? `timeout ${timeoutSeconds} ${command}` : command;
}
