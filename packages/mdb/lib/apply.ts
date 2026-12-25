import type { MdbConfig } from "./config";
import { execCapture, type DoctorExec } from "./doctor";
import { writeConfCommand } from "./install";
import { MONGOD_CONF_PATH, mongodConf } from "./mongodConf";

/**
 * `mdb apply` — converge the running server to the config, idempotently.
 *
 *   - the rendered `/etc/mongod.conf` is compared with the file on disk: it is
 *     rewritten **only** when it differs;
 *   - the service is restarted when the file changed, started when it is not
 *     active, left alone otherwise.
 *
 * No packages, no users, no keyfiles — the config is the source of truth and
 * `apply` makes the server match it. (`--dry-run` reports, changes nothing.)
 */

export type ApplyActionStatus = "done" | "unchanged" | "planned" | "failed";
export type ApplyAction = { id: string; title: string; status: ApplyActionStatus; detail?: string };
export type ApplyResult = { ok: boolean; changed: boolean; actions: ApplyAction[] };

/** Compare two mongod.conf texts the way a human would: trimmed. */
export function sameConf(a: string, b: string): boolean {
    return a.trim() === b.trim();
}

export type ApplyOptions = {
    exec?: DoctorExec;
    dryRun?: boolean;
};

export async function runApply(config: MdbConfig, options: ApplyOptions = {}): Promise<ApplyResult> {
    const exec = options.exec ?? execCapture;
    const dryRun = options.dryRun === true;
    const service = config.service.name;

    // The desired file — throws first on an invalid config (same rules as install)
    const desired = mongodConf(config);
    const actions: ApplyAction[] = [];
    let changed = false;
    let ok = true;

    // 1. /etc/mongod.conf — rewrite only when different
    const current = await exec(`sudo cat ${MONGOD_CONF_PATH}`);
    const missing = current.code !== 0;
    if (missing || !sameConf(current.out, desired)) {
        changed = true;
        if (dryRun) {
            actions.push({
                id: "mongod-conf",
                title: missing ? `would create ${MONGOD_CONF_PATH}` : `would rewrite ${MONGOD_CONF_PATH} (differs from the rendered config)`,
                status: "planned",
            });
        } else {
            const res = await exec(writeConfCommand(config));
            const fine = res.code === 0;
            ok &&= fine;
            actions.push({
                id: "mongod-conf",
                title: missing ? `created ${MONGOD_CONF_PATH}` : `rewrote ${MONGOD_CONF_PATH}`,
                status: fine ? "done" : "failed",
                ...(fine ? {} : { detail: res.out.trim() || `exit ${res.code}` }),
            });
        }
    } else {
        actions.push({ id: "mongod-conf", title: `${MONGOD_CONF_PATH} is up to date`, status: "unchanged" });
    }

    // 2. the service — restart on change, start when down, nothing when active and unchanged
    const active = await exec(`systemctl is-active ${service}`);
    const isActive = active.out.trim().split(/\r?\n/)[0] === "active";

    if (changed) {
        if (dryRun) {
            actions.push({ id: "service", title: `would restart ${service} (config changed)`, status: "planned" });
        } else {
            const res = await exec(`sudo systemctl restart ${service}`);
            const fine = res.code === 0;
            ok &&= fine;
            actions.push({
                id: "service",
                title: `restarted ${service} (config changed)`,
                status: fine ? "done" : "failed",
                ...(fine ? {} : { detail: res.out.trim() || `exit ${res.code}` }),
            });
        }
    } else if (!isActive) {
        if (dryRun) {
            actions.push({ id: "service", title: `would start ${service} (not active)`, status: "planned" });
        } else {
            const res = await exec(`sudo systemctl start ${service}`);
            const fine = res.code === 0;
            ok &&= fine;
            actions.push({
                id: "service",
                title: `started ${service} (not active)`,
                status: fine ? "done" : "failed",
                ...(fine ? {} : { detail: res.out.trim() || `exit ${res.code}` }),
            });
        }
    } else {
        actions.push({ id: "service", title: `${service} is active`, status: "unchanged" });
    }

    return { ok, changed, actions };
}

/** The summary line of `mdb apply`. */
export function applySummary(result: ApplyResult, dryRun = false): string {
    const mark = (status: ApplyActionStatus) => (status === "done" || status === "planned" ? "✓" : status === "unchanged" ? "·" : "✗");
    const lines = result.actions.map((a) => `${mark(a.status)} ${a.title}${a.detail ? ` — ${a.detail}` : ""}`);
    lines.push("");
    if (!result.ok) lines.push("apply: FAILED");
    else if (dryRun) lines.push(result.changed ? "apply --dry-run: changes pending" : "apply --dry-run: nothing to do");
    else lines.push(result.changed ? "apply: converged" : "apply: nothing to do — already up to date");
    return lines.join("\n");
}
