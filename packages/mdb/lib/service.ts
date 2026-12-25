/**
 * The `mongod` service — the systemd unit installed by the MongoDB packages.
 * `start`, `stop` and `restart` are one `systemctl` call each; `status` reads
 * the unit state and prints the connection string.
 */

export type ServiceAction = "start" | "stop" | "restart";

/** `sudo systemctl start mongod` */
export function serviceCommand(action: ServiceAction, serviceName = "mongod"): string {
    return `sudo systemctl ${action} ${serviceName}`;
}

/** `systemctl status mongod --no-pager` (no pager: the output must end). */
export function statusCommand(serviceName = "mongod"): string {
    return `systemctl status ${serviceName} --no-pager`;
}

/** `mongodb://127.0.0.1:27017` — what a client connects to on this machine. */
export function connectionString(port: number, bindIp = "127.0.0.1"): string {
    const host = bindIp === "0.0.0.0" || bindIp === "::" ? "127.0.0.1" : bindIp;
    return `mongodb://${host}:${port}`;
}
