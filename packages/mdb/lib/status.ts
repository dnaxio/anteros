import type { MdbConfig } from "./config";
import { execCapture, type DoctorExec } from "./doctor";
import { pingCommand } from "./shell";

/**
 * `mdb status` — the unit state (systemctl) **and** a real `mongosh` ping:
 * a service can be `active` while mongod is stuck, still starting, or
 * rejecting the credentials.
 */

/** Seconds `mongosh` gets before the ping is called a failure (`timeout N`). */
export const PING_TIMEOUT_SECONDS = 15;

export type PingState = "ok" | "fail" | "skipped";
export type PingResult = { state: PingState; detail: string; command?: string };

export type PingOptions = {
    /** Admin password (default: `auth.password`; required when `auth.enabled`). */
    password?: string;
    timeoutSeconds?: number;
    exec?: DoctorExec;
};

/**
 * Run the ping and interpret the answer.
 *
 * - `ok` — mongosh exited 0 and printed `1` (`runCommand({ping: 1}).ok`)
 * - `skipped` — no credentials while `auth.enabled`, or mongosh is not installed
 * - `fail` — timeout, connection refused, auth error…
 */
export async function pingServer(config: MdbConfig, options: PingOptions = {}): Promise<PingResult> {
    const password = options.password ?? config.auth.password ?? "";
    if (config.auth.enabled && !password) {
        return {
            state: "skipped",
            detail: "no admin password configured (auth.password, `mdb secret set auth.password`, MDB_ADMIN_PASSWORD)",
        };
    }

    const command = pingCommand(config, {
        password: password || undefined,
        timeoutSeconds: options.timeoutSeconds ?? PING_TIMEOUT_SECONDS,
    });
    const exec = options.exec ?? execCapture;
    let result: { code: number; out: string };
    try {
        result = await exec(command);
    } catch (err: any) {
        return { state: "fail", detail: err?.message ?? String(err), command };
    }

    // a dev machine without GNU `timeout` (macOS): retry the bare mongosh command once
    if (result.code === 127 && /timeout/i.test(result.out) && !/mongosh/i.test(result.out.split("\n")[0] ?? "")) {
        result = await exec(pingCommand(config, { password: password || undefined }));
    }

    const output = result.out ?? "";
    if (result.code === 127 || /command not found|No such file or directory.*mongosh/i.test(output)) {
        return { state: "skipped", detail: "mongosh is not installed — cannot test the connection", command };
    }

    const answered = result.code === 0 && output.split(/\r?\n/).some((line) => line.trim() === "1");
    if (answered) return { state: "ok", detail: "MongoDB responded (ping)", command };

    const firstLine = output.split(/\r?\n/).find((line) => line.trim())?.trim() ?? "";
    return {
        state: "fail",
        detail: firstLine || `mongosh exited with code ${result.code}`,
        command,
    };
}

/** The line `mdb status` prints for the ping. */
export function pingLine(result: PingResult): string {
    if (result.state === "ok") return `✓ ${result.detail}`;
    if (result.state === "skipped") return `! ping not tested — ${result.detail}`;
    return `✗ MongoDB does not respond — ${result.detail}`;
}

export type WaitOptions = PingOptions & {
    /** How long to wait for the ping to succeed, in seconds (default 30). */
    timeoutSeconds?: number;
    /** Pause between two attempts, in milliseconds (default 1000). */
    intervalMs?: number;
};

/**
 * `mdb status --wait <seconds>` — poll the ping until MongoDB answers or the
 * deadline passes. Useful as a readiness probe after a start/restart/upgrade.
 */
export async function waitForPing(config: MdbConfig, options: WaitOptions = {}): Promise<PingResult> {
    const totalMs = Math.max(0, (options.timeoutSeconds ?? 30) * 1000);
    const intervalMs = options.intervalMs ?? 1000;
    const deadline = Date.now() + totalMs;
    let last: PingResult = { state: "fail", detail: "not tried yet" };
    for (;;) {
        last = await pingServer(config, options);
        if (last.state === "ok" || last.state === "skipped") return last;
        if (Date.now() >= deadline) return last;
        await Bun.sleep(Math.min(intervalMs, Math.max(0, deadline - Date.now())));
    }
}
