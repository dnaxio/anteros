import { chmod, mkdir, stat, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { MdbError } from "./errors";
import { shellQuote } from "./mongodConf";

/**
 * The two secret files mdb generates:
 *
 * - the replica set **keyfile** — the shared secret every member authenticates
 *   with (MongoDB docs: `openssl rand -base64 756 > <keyFile>`, `chmod 400`).
 *   One keyfile per replica set: every member must share the same file.
 * - the Percona **data-at-rest encryption key file** (32 random bytes → base64,
 *   `chmod 600`) — local to one server, **never** shared (Percona docs:
 *   `openssl rand -base64 32 > <keyFile>`).
 *
 * Both are produced **in process** (`crypto.getRandomValues` → base64 — the
 * exact shape `openssl rand` gives), then written:
 *
 * - locally when the directory is writable (`mdb keyfile generate --path ./keyfile`),
 * - through `sudo` when it is not (`/etc/mongodb/keyfile` owned by `mongodb`).
 */

export const KEYFILE_BYTES = 756;
/** base64 of 756 bytes = 756 / 3 * 4 = 1008 characters. */
export const KEYFILE_CHARS = (KEYFILE_BYTES / 3) * 4;

/** 756 random bytes, base64 — the same content `openssl rand -base64 756` writes. */
export function generateKeyfileContent(): string {
    const bytes = new Uint8Array(KEYFILE_BYTES);
    crypto.getRandomValues(bytes);
    return Buffer.from(bytes).toString("base64");
}

/** Percona data-at-rest encryption key: 32 random bytes (`openssl rand -base64 32`). */
export const ENCRYPTION_KEY_BYTES = 32;
/** base64 of 32 bytes = 44 characters (with the `=` padding). */
export const ENCRYPTION_KEY_CHARS = Math.ceil(ENCRYPTION_KEY_BYTES / 3) * 4;

/** 32 random bytes, base64 — the same content `openssl rand -base64 32` writes. */
export function generateEncryptionKeyContent(): string {
    const bytes = new Uint8Array(ENCRYPTION_KEY_BYTES);
    crypto.getRandomValues(bytes);
    return Buffer.from(bytes).toString("base64");
}

/** An absolute path made of safe characters — the keyfile path never carries a shell metacharacter. */
export function assertKeyfilePath(raw: string): string {
    const path = String(raw ?? "").trim();
    if (!/^\/[A-Za-z0-9._/-]+$/.test(path) || path.includes("..") || path === "/") {
        throw new MdbError(
            `Invalid keyfile path '${raw}' — expected an absolute path (letters, digits, '.', '_', '-', '/')`,
            "KEYFILE_PATH_INVALID",
        );
    }
    return path.replace(/\/+$/, "");
}

export type KeyfileState = {
    path: string;
    exists: boolean;
    /** false when the file exists but this user cannot stat it (0400 owned by mongodb). */
    readable: boolean;
    bytes: number | null;
    mode: string | null;
};

/** What the keyfile looks like from here — existence, size, permissions. */
export async function keyfileState(path: string): Promise<KeyfileState> {
    try {
        const info = await stat(path);
        return {
            path,
            exists: true,
            readable: true,
            bytes: info.size,
            mode: `0${(info.mode & 0o777).toString(8)}`,
        };
    } catch (err: any) {
        if (err?.code === "ENOENT") return { path, exists: false, readable: true, bytes: null, mode: null };
        return { path, exists: true, readable: false, bytes: null, mode: null };
    }
}

/** The two secret files: the replica set keyfile (0400) and the Percona encryption key (0600). */
export type SecretFileKind = "keyfile" | "encryption";

/**
 * The `sudo` command that writes the secret file and locks it down: the directory
 * owned by `mongodb` (0700), the file `chmod 400` (keyfile) or `chmod 600`
 * (encryption key), `chown mongodb:mongodb`.
 * With `force: false` the script refuses to overwrite an existing file (exit 17).
 */
export function keyfileSudoCommand(
    path: string,
    content: string,
    force = false,
    options: { kind?: SecretFileKind } = {},
): string {
    const kind = options.kind ?? "keyfile";
    const mode = kind === "encryption" ? "600" : "400";
    const label = kind === "encryption" ? "encryption key file" : "keyfile";
    const dir = dirname(path);
    const guard =
        `if [ -e "$1" ] && [ "$2" != "1" ]; then echo "mdb: ${label} $1 already exists — use --force to overwrite" >&2; exit 17; fi; ` +
        `umask 077; cat > "$1"`;
    const body = content.endsWith("\n") ? content : `${content}\n`;
    return (
        `sudo install -d -o mongodb -g mongodb -m 700 ${shellQuote(dir)} && ` +
        `sudo sh -c ${shellQuote(guard)} _ ${shellQuote(path)} ${force ? "'1'" : "'0'"} <<'EOF'\n${body}EOF\n` +
        `sudo chmod ${mode} ${shellQuote(path)} && sudo chown mongodb:mongodb ${shellQuote(path)}`
    );
}

export type KeyfileWriteResult = { path: string; chars: number; mode: "local" | "sudo" };

/**
 * Write a secret file: `crypto` content → the file (mode 0400 for the replica set
 * keyfile, 0600 for the encryption key).
 *
 * Local when this user can write the target directory (a work machine,
 * `--path /tmp/keyfile`), otherwise the `sudo` path — the standard
 * `/etc/mongodb/keyfile` owned by `mongodb`. Refuses an existing file unless
 * `force` (overwriting breaks the members that share the old keyfile, or makes
 * the encrypted data unreadable).
 */
export async function writeKeyfile(
    rawPath: string,
    options: { force?: boolean; content?: string; sudo?: (command: string) => Promise<number>; kind?: SecretFileKind } = {},
): Promise<KeyfileWriteResult> {
    const kind = options.kind ?? "keyfile";
    const path = assertKeyfilePath(rawPath);
    const content = options.content ?? (kind === "encryption" ? generateEncryptionKeyContent() : generateKeyfileContent());
    const force = options.force === true;
    const existsCode = kind === "encryption" ? "ENCRYPTION_KEY_EXISTS" : "KEYFILE_EXISTS";
    const existsMessage =
        kind === "encryption"
            ? `${path} already exists — use --force to overwrite the encryption key (the data encrypted with the old key becomes unreadable)`
            : `${path} already exists — every replica set member must share the same keyfile; use --force to overwrite it`;

    const state = await keyfileState(path);
    if (state.exists && state.readable && !force) {
        throw new MdbError(existsMessage, existsCode);
    }

    const fileMode = kind === "encryption" ? 0o600 : 0o400;
    try {
        await mkdir(dirname(path), { recursive: true });
        await writeFile(path, content, { mode: 0o600 });
        await chmod(path, fileMode);
        return { path, chars: content.length, mode: "local" };
    } catch (err: any) {
        if (err?.code !== "EACCES" && err?.code !== "EPERM" && err?.code !== "EROFS") throw err;
    }

    if (!options.sudo) {
        throw new MdbError(
            `${path} is not writable by this user — run as root, or with sudo available`,
            "KEYFILE_SUDO_REQUIRED",
        );
    }
    const command = keyfileSudoCommand(path, content, force, { kind });
    const code = await options.sudo(command);
    if (code !== 0) {
        throw new MdbError(
            code === 17
                ? existsMessage
                : `could not write the ${kind === "encryption" ? "encryption key" : "keyfile"} ${path} (exit ${code})`,
            code === 17 ? existsCode : "KEYFILE_WRITE_FAILED",
        );
    }
    return { path, chars: content.length, mode: "sudo" };
}

/** Write the Percona data-at-rest encryption key file (32 random bytes → base64, mode 0600). */
export async function writeEncryptionKey(
    rawPath: string,
    options: { force?: boolean; content?: string; sudo?: (command: string) => Promise<number> } = {},
): Promise<KeyfileWriteResult> {
    return writeKeyfile(rawPath, { ...options, kind: "encryption" });
}
