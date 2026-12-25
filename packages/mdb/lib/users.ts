import { randomBytes } from "node:crypto";
import { MdbError } from "./errors";
import { shellQuote } from "./mongodConf";
import { shellHost } from "./shell";
import type { MdbConfig } from "./config";

/**
 * `mdb user` — the users besides the admin (`auth.username`) and the backup
 * user, created through `mongosh --eval` scripts. Every input is validated
 * before it is interpolated into a script: a name or role is a bare identifier,
 * never code.
 */

/** The built-in database roles a `--role` may name without `@db`. */
export const BUILTIN_ROLES = [
    "read",
    "readWrite",
    "dbAdmin",
    "dbOwner",
    "clusterMonitor",
    "hostManager",
    "clusterManager",
    "userAdmin",
    "backup",
    "restore",
    "root",
    "readAnyDatabase",
    "readWriteAnyDatabase",
    "userAdminAnyDatabase",
    "dbAdminAnyDatabase",
] as const;

const IDENTIFIER_RE = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,63}$/;

export type UserRole = { role: string; db: string };

export type UserConnection = {
    /** Override the mongosh target (default: this host / `mongod.port`). */
    host?: string;
    port?: number;
    /** Admin password (default: `auth.password`, else `$MDB_ADMIN_PASSWORD`). */
    password?: string;
};

/** A user name (`app_user`) — letters, digits, `_`, `.`, `-`. */
export function assertUserName(raw: string): string {
    const name = String(raw ?? "").trim();
    if (!IDENTIFIER_RE.test(name)) {
        throw new MdbError(
            `'${raw}' is not a valid user name — letters, digits, '_', '.' and '-' only (max 64)`,
            "USER_NAME_INVALID",
        );
    }
    return name;
}

/** A database name (`appdb`) — same identifier rules, no dot. */
export function assertDatabaseName(raw: string): string {
    const db = String(raw ?? "").trim();
    if (!/^[A-Za-z0-9_-]{1,63}$/.test(db)) {
        throw new MdbError(`'${raw}' is not a valid database name — letters, digits, '_' and '-' only`, "USER_DB_INVALID");
    }
    return db;
}

/**
 * A role: a built-in name (`readWrite`, on `defaultDb`) or `role@db`
 * (`readWrite@appdb`, `myRole@otherDb`).
 */
export function parseUserRole(raw: string, defaultDb: string): UserRole {
    const text = String(raw ?? "").trim();
    if (!text) throw new MdbError("a role cannot be empty — e.g. readWrite or readWrite@appdb", "USER_ROLE_INVALID");
    const at = text.lastIndexOf("@");
    const role = at === -1 ? text : text.slice(0, at);
    const db = at === -1 ? defaultDb : text.slice(at + 1);
    if (!IDENTIFIER_RE.test(role) || !/^[A-Za-z0-9_-]{1,63}$/.test(db)) {
        throw new MdbError(`'${raw}' is not a valid role — expected readWrite or readWrite@appdb`, "USER_ROLE_INVALID");
    }
    // a role name given without @db must be a built-in database role
    if (at === -1 && !(BUILTIN_ROLES as readonly string[]).includes(role)) {
        throw new MdbError(
            `'${role}' is not a built-in role — use ${BUILTIN_ROLES.join(", ")}, or a custom role as name@database`,
            "USER_ROLE_INVALID",
        );
    }
    return { role, db };
}

/** One or more roles (comma-separated or repeated `--role`), on `defaultDb`. */
export function parseUserRoles(values: string[], defaultDb: string): UserRole[] {
    const roles = values
        .flatMap((value) => String(value).split(","))
        .map((value) => value.trim())
        .filter(Boolean)
        .map((value) => parseUserRole(value, defaultDb));
    if (!roles.length) {
        throw new MdbError("at least one --role is required — e.g. --role readWrite (or readWrite@appdb)", "USER_ROLE_INVALID");
    }
    return roles;
}

/** A random password (24 chars, base64url) — for `mdb user add` without `--password`. */
export function generateUserPassword(bytes = 18): string {
    return randomBytes(bytes).toString("base64url");
}

/** Never drop the admin user the config owns (`auth.username`). */
export function assertNotAdminUser(config: MdbConfig, name: string): void {
    if (name === config.auth.username) {
        throw new MdbError(
            `'${name}' is the admin user configured in [auth] — refusing to drop it (change auth.username, or do it by hand)`,
            "USER_ADMIN_PROTECTED",
        );
    }
}

/**
 * The admin credentials for the user commands — a server with authorization on
 * needs them; without auth (`auth.enabled` false and no replica set) there is
 * nothing to authenticate against.
 */
export function userAdminAuth(config: MdbConfig, options: { password?: string } = {}): string {
    if (!config.auth.enabled && !config.replicaSet.name) return "";
    const password = options.password ?? config.auth.password;
    const pw = password ? shellQuote(password) : '"$MDB_ADMIN_PASSWORD"';
    return ` --username ${shellQuote(config.auth.username)} --password ${pw} --authenticationDatabase ${shellQuote(config.auth.db)}`;
}

/** `mongosh --quiet --host … --port … [auth] --eval '<script>'`. */
export function userCommand(config: MdbConfig, script: string, options: UserConnection = {}): string {
    const host = options.host ? shellQuote(options.host) : shellHost(config);
    const port = options.port ?? config.mongod.port;
    return `mongosh --quiet --host ${host} --port ${port}${userAdminAuth(config, options)} --eval ${shellQuote(script)}`;
}

export type CreateUserInput = {
    name: string;
    db: string;
    roles: UserRole[];
    password: string;
};

/** `db.getSiblingDB(db).createUser({user, pwd, roles})` — every field JSON-encoded. */
export function createUserScript(input: CreateUserInput): string {
    return (
        `db.getSiblingDB(${JSON.stringify(input.db)})` +
        `.createUser({user: ${JSON.stringify(input.name)}, pwd: ${JSON.stringify(input.password)}, ` +
        `roles: ${JSON.stringify(input.roles)}})`
    );
}

export function createUserCommand(config: MdbConfig, input: CreateUserInput, options: UserConnection = {}): string {
    return userCommand(config, createUserScript(input), options);
}

/** `db.getUsers()` printed as one JSON line — `parseUserList` reads it back. */
export function listUsersScript(db: string): string {
    return (
        `const us = db.getSiblingDB(${JSON.stringify(db)}).getUsers(); ` +
        "print(JSON.stringify(us.map(u => ({user: u.user, db: u.db, roles: (u.roles || []).map(r => r.role + '@' + r.db)}))))"
    );
}

export function listUsersCommand(config: MdbConfig, options: UserConnection & { db?: string } = {}): string {
    return userCommand(config, listUsersScript(options.db || config.auth.db), options);
}

export function dropUserScript(db: string, name: string): string {
    return `db.getSiblingDB(${JSON.stringify(db)}).dropUser(${JSON.stringify(name)})`;
}

export function dropUserCommand(config: MdbConfig, name: string, options: UserConnection & { db?: string } = {}): string {
    return userCommand(config, dropUserScript(options.db || config.auth.db, name), options);
}

export function grantRolesScript(db: string, name: string, roles: UserRole[]): string {
    return `db.getSiblingDB(${JSON.stringify(db)}).grantRolesToUser(${JSON.stringify(name)}, ${JSON.stringify(roles)})`;
}

export function grantRolesCommand(config: MdbConfig, name: string, roles: UserRole[], options: UserConnection & { db?: string } = {}): string {
    return userCommand(config, grantRolesScript(options.db || config.auth.db, name, roles), options);
}

export type UserRow = { user: string; db: string; roles: string[] };

/** Read the JSON line printed by `listUsersScript()` out of a mongosh output. */
export function parseUserList(output: string): UserRow[] | null {
    const line = output
        .split(/\r?\n/)
        .reverse()
        .find((l) => l.trim().startsWith("["));
    if (!line) return null;
    try {
        const raw = JSON.parse(line.trim());
        if (!Array.isArray(raw)) return null;
        return raw.map((u: any) => ({
            user: String(u?.user ?? ""),
            db: String(u?.db ?? ""),
            roles: Array.isArray(u?.roles) ? u.roles.map(String) : [],
        }));
    } catch {
        return null;
    }
}
