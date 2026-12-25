import { dirname } from "node:path";
import { MdbError } from "./errors";
import { shellQuote } from "./mongodConf";
import type { MdbConfig } from "./config";
import type { PlanStep } from "./install";
import { shellHost } from "./shell";

/**
 * Replica set — the membership config, the shared keyfile and `rs.initiate`.
 *
 *   [replicaSet]
 *   name = "rs0"
 *   keyFile = "/etc/mongodb/keyfile"     # shared secret, openssl rand -base64 756
 *   members = []                          # ["mongo1.example.net:27017", …] — empty = this host
 *
 * Docs: https://www.mongodb.com/docs/v8.0/tutorial/deploy-replica-set-with-keyfile-access-control/
 *
 * `security.keyFile` **implies `security.authorization`** — a replica set with a
 * keyfile always runs with access control. The install therefore bootstraps
 * differently from a standalone: it starts directly with authorization, runs
 * `rs.initiate` then creates the first user through the **localhost exception**
 * (open until a first user exists).
 */

export type ReplicaMember = { _id: number; host: string };

/** A replica set is configured as soon as it has a name. */
export function replicaSetEnabled(config: MdbConfig): boolean {
    return Boolean(config.replicaSet.name);
}

/** The member host:port this server advertises by default — `bind_ip:port`, 0.0.0.0 → 127.0.0.1. */
export function defaultReplicaMember(config: MdbConfig): string {
    const first = (config.mongod.bind_ip ?? "").split(",")[0]!.trim();
    const host = !first || first === "0.0.0.0" || first === "::" ? "127.0.0.1" : first;
    const formatted = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
    return `${formatted}:${config.mongod.port}`;
}

/** The `members` array for `rs.initiate` — `replicaSet.members`, or this host alone. */
export function replicaMembers(config: MdbConfig): ReplicaMember[] {
    const hosts = config.replicaSet.members.length ? config.replicaSet.members : [defaultReplicaMember(config)];
    return hosts.map((host, index) => ({ _id: index, host }));
}

/** The document handed to `rs.initiate({…})`. */
export function replicaInitDocument(config: MdbConfig): { _id: string; members: ReplicaMember[] } {
    return { _id: config.replicaSet.name, members: replicaMembers(config) };
}

/**
 * The command that creates the shared keyfile if it is missing — `openssl rand
 * -base64 756`, `chmod 400`, owned by `mongodb`. Idempotent: an existing keyfile
 * is kept (every member must share the same key).
 */
export function replicaKeyfileCommand(config: MdbConfig): string {
    const file = config.replicaSet.keyFile;
    if (!file) throw new MdbError("replicaSet.keyFile is empty", "REPLICA_KEY_REQUIRED");
    const dir = dirname(file);
    const create = `test -f ${file} || openssl rand -base64 756 > ${file}`;
    return [
        `sudo install -d -o mongodb -g mongodb -m 700 ${shellQuote(dir)}`,
        `sudo sh -c ${shellQuote(create)}`,
        `sudo chmod 400 ${shellQuote(file)}`,
        `sudo chown mongodb:mongodb ${shellQuote(file)}`,
    ].join(" && ");
}

/**
 * The `mongosh` script that runs `rs.initiate` on this member — idempotent (an
 * already-initiated set is left alone) — and waits for this node to become
 * PRIMARY (`isWritablePrimary`, up to 30 s) so the next step can create the
 * first user on the primary.
 */
export function replicaInitScript(config: MdbConfig): string {
    const doc = JSON.stringify(replicaInitDocument(config));
    return (
        `let pending = false; try { rs.status() } catch (e) { pending = true } ` +
        `if (pending) { try { rs.initiate(${doc}) } catch (e) { if (e.code !== 23) throw e } } ` +
        `for (let i = 0; i < 60; i++) { if (db.adminCommand({hello: 1}).isWritablePrimary) break; sleep(500) }`
    );
}

/** The `mongosh` command that initiates the replica set from this host. */
export function replicaInitCommand(config: MdbConfig): string {
    return `mongosh --quiet --host 127.0.0.1 --port ${config.mongod.port} --eval ${shellQuote(replicaInitScript(config))}`;
}

/** The install steps for the replica set: the keyfile (before the conf), then `rs.initiate` (after the start). */
export function replicaKeyfileStep(config: MdbConfig): PlanStep {
    return {
        id: "replica-keyfile",
        title: `Create the replica set keyfile (${config.replicaSet.keyFile})`,
        command: replicaKeyfileCommand(config),
    };
}

export function replicaInitStep(config: MdbConfig): PlanStep {
    const members = replicaMembers(config).map((m) => m.host).join(", ");
    return {
        id: "replica-init",
        title: `Initiate the replica set '${config.replicaSet.name}' (${members}) and wait for PRIMARY`,
        command: replicaInitCommand(config),
    };
}

// ── rs.add / rs.remove / rs.status / rs.stepdown ────────────────────────────

/** `host:port` of a replica set member — IPv4, hostname or bracketed IPv6. */
export const REPLICA_MEMBER_RE = /^(\[[0-9a-fA-F:]+\]|[A-Za-z0-9][A-Za-z0-9._-]*):(\d{1,5})$/;

export type ReplicaCommandOptions = {
    /** Target another member (default: this host / `mongod.port`). */
    host?: string;
    port?: number;
    /** Admin password (default: `auth.password`; otherwise `$MDB_ADMIN_PASSWORD`). */
    password?: string;
};

/** Refuse everything replica-set related on a config that has no `replicaSet.name`. */
export function assertReplicaSetEnabled(config: MdbConfig): void {
    if (!config.replicaSet.name) {
        throw new MdbError(
            "replicaSet.name is empty — this config is not a replica set (mdb config set replicaSet.name rs0)",
            "RS_NOT_CONFIGURED",
        );
    }
}

/** Validate a `host:port` member argument (same shape as `replicaSet.members`). */
export function assertReplicaMember(raw: string): string {
    const member = String(raw ?? "").trim();
    const m = REPLICA_MEMBER_RE.exec(member);
    const port = m ? Number(m[2]) : NaN;
    if (!m || !Number.isInteger(port) || port < 1 || port > 65535) {
        throw new MdbError(
            `'${raw}' is not a replica set member — expected host:port (e.g. mongo2.example.net:27017 or [::1]:27017)`,
            "RS_MEMBER_INVALID",
        );
    }
    return member;
}

/** Refuse to remove the last configured member — that would leave an empty member list. */
export function assertRemovableMember(config: MdbConfig, member: string): void {
    const configured = config.replicaSet.members.length ? config.replicaSet.members : [defaultReplicaMember(config)];
    if (configured.length <= 1 && configured[0] === member) {
        throw new MdbError(
            `'${member}' is the last member of replica set '${config.replicaSet.name}' — remove it with rs.reconfig by hand if you really mean to`,
            "RS_LAST_MEMBER",
        );
    }
}

/**
 * The admin credentials every rs.* command needs: a replica set runs with `security.keyFile`,
 * which implies authorization. The password comes from `auth.password` / `--password`, or from
 * `$MDB_ADMIN_PASSWORD` at run time when the config keeps it empty.
 */
export function replicaAdminAuth(config: MdbConfig, options: { password?: string } = {}): string {
    const password = options.password ?? config.auth.password;
    const pw = password ? shellQuote(password) : '"$MDB_ADMIN_PASSWORD"';
    return ` --username ${shellQuote(config.auth.username)} --password ${pw} --authenticationDatabase ${shellQuote(config.auth.db)}`;
}

/** `mongosh --host … --port … --username … --eval '<script>'` on this member (or another one). */
export function replicaCommand(config: MdbConfig, script: string, options: ReplicaCommandOptions = {}): string {
    const host = options.host ? shellQuote(options.host) : shellHost(config);
    const port = options.port ?? config.mongod.port;
    return `mongosh --quiet --host ${host} --port ${port}${replicaAdminAuth(config, options)} --eval ${shellQuote(script)}`;
}

/** `rs.status()` printed as one JSON line — `parseReplicaStatus` reads it back. */
export function replicaStatusScript(): string {
    return (
        "const s = rs.status(); " +
        "print(JSON.stringify({set: s.set, members: s.members.map(m => ({name: m.name, state: m.stateStr, health: m.health}))}))"
    );
}

/** `rs.add("host:port")` — or a forced reconfig when the node already holds data. */
export function replicaAddScript(member: string, options: { force?: boolean } = {}): string {
    const host = JSON.stringify(member);
    if (!options.force) return `rs.add(${host})`;
    return (
        `const c = rs.conf(); ` +
        `c.members.push({_id: Math.max(...c.members.map(m => m._id)) + 1, host: ${host}}); ` +
        `rs.reconfig(c, {force: true})`
    );
}

export function replicaRemoveScript(member: string): string {
    return `rs.remove(${JSON.stringify(member)})`;
}

export function replicaStepdownScript(seconds?: number): string {
    return seconds && seconds > 0 ? `rs.stepDown(${seconds})` : "rs.stepDown()";
}

export function replicaStatusCommand(config: MdbConfig, options: ReplicaCommandOptions = {}): string {
    return replicaCommand(config, replicaStatusScript(), options);
}

export function replicaAddCommand(config: MdbConfig, member: string, options: ReplicaCommandOptions & { force?: boolean } = {}): string {
    return replicaCommand(config, replicaAddScript(member, { force: options.force }), options);
}

export function replicaRemoveCommand(config: MdbConfig, member: string, options: ReplicaCommandOptions = {}): string {
    return replicaCommand(config, replicaRemoveScript(member), options);
}

export function replicaStepdownCommand(config: MdbConfig, options: ReplicaCommandOptions & { seconds?: number } = {}): string {
    return replicaCommand(config, replicaStepdownScript(options.seconds), options);
}

export type ReplicaStatusMember = { name: string; state: string; health: number };
export type ReplicaStatus = { set?: string; members: ReplicaStatusMember[] };

/** Read the JSON line printed by `replicaStatusScript()` out of a mongosh output. */
export function parseReplicaStatus(output: string): ReplicaStatus | null {
    const line = output
        .split(/\r?\n/)
        .reverse()
        .find((l) => l.trim().startsWith("{"));
    if (!line) return null;
    try {
        const raw = JSON.parse(line.trim());
        if (!raw || !Array.isArray(raw.members)) return null;
        return {
            set: typeof raw.set === "string" ? raw.set : undefined,
            members: raw.members.map((m: any) => ({
                name: String(m?.name ?? ""),
                state: String(m?.state ?? "UNKNOWN"),
                health: Number(m?.health ?? 0),
            })),
        };
    } catch {
        return null;
    }
}

