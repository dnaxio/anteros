import { MdbError } from "./errors";
import { shellQuote } from "./mongodConf";
import type { DestinationConfig, MdbConfig } from "./config";
import { getSecret } from "./secrets";
import { basename } from "node:path";

/**
 * The **destinations** of the backup archive — `backup.destination`, an **array** of
 * places the archive is sent to after the dump: **SFTP** or **S3** (any S3-compatible
 * store: AWS S3, MinIO, Ceph RGW, Cloudflare R2, Wasabi…). Every destination of the
 * array receives the archive.
 *
 *   "backup": {
 *     "destination": [
 *       { "type": "sftp", "host": "backup.example.net", "port": 22, "user": "mdb",
 *         "identityFile": "/root/.ssh/backup", "directory": "/srv/backups/mdb" },
 *       { "type": "s3", "bucket": "my-mongo-backups", "region": "eu-west-3",
 *         "accessKeyId": "AKIA…", "prefix": "mdb/" }
 *     ]
 *   }
 *
 * `mdb backup` sends the archive **after** a successful dump and **before** the
 * retention deletes the old local archives — a failed transfer never prunes
 * anything. `mdb backup send [archive | --latest]` sends an existing archive.
 *
 * SFTP goes through `sftp` (OpenSSH) with a batch on stdin; a password is fed
 * through `sshpass -e` (`SSHPASS` in the env — never on the command line). S3
 * is signed here (AWS Signature V4) and sent with `fetch` — no aws CLI, no SDK.
 */

export type DestinationType = "none" | "sftp" | "s3";

/** Is a destination configured? */
export function destinationEnabled(config: MdbConfig): boolean {
    return config.backup.destination.length > 0;
}

export type SftpSettings = {
    host: string;
    port: number;
    user: string;
    identityFile: string;
    password: string;
    directory: string;
};

export type S3Settings = {
    bucket: string;
    region: string;
    endpoint: string;
    accessKeyId: string;
    secretAccessKey: string;
    prefix: string;
    forcePathStyle: boolean;
};

export type DestinationSettings =
    | { index: number; type: "sftp"; sftp: SftpSettings }
    | { index: number; type: "s3"; s3: S3Settings };

/**
 * The settings of ONE destination — cross-field rules first: every field the
 * chosen type needs must be there, or the error names the field and its index.
 */
export function destinationSettingsAt(config: MdbConfig, index: number): DestinationSettings {
    const u = config.backup.destination[index];
    if (!u) {
        throw new MdbError(`backup.destination[${index}] does not exist — ${config.backup.destination.length} destination(s) configured`, "DESTINATION_INVALID");
    }
    const label = `backup.destination[${index}]`;
    const set = (field: string) => `mdb config set backup.destination.${index}.${field}`;

    if (u.type === "sftp") {
        if (!u.host) {
            throw new MdbError(
                `${label}.host is empty (type is 'sftp') — set the SFTP server (${set("host")} backup.example.net)`,
                "DESTINATION_HOST_REQUIRED",
            );
        }
        if (!u.user) {
            throw new MdbError(
                `${label}.user is empty (type is 'sftp') — set the SFTP user (${set("user")} mdb)`,
                "DESTINATION_USER_REQUIRED",
            );
        }
        if (!u.directory) {
            throw new MdbError(
                `${label}.directory is empty (type is 'sftp') — set the remote directory (${set("directory")} /srv/backups/mdb)`,
                "DESTINATION_DIRECTORY_REQUIRED",
            );
        }
        return {
            index,
            type: "sftp",
            sftp: {
                host: u.host,
                port: u.port || 22,
                user: u.user,
                identityFile: u.identityFile,
                password: u.password,
                directory: u.directory.replace(/\/+$/, ""),
            },
        };
    }

    if (u.type === "s3") {
        if (!u.bucket) {
            throw new MdbError(
                `${label}.bucket is empty (type is 's3') — set the bucket (${set("bucket")} my-mongo-backups)`,
                "DESTINATION_BUCKET_REQUIRED",
            );
        }
        if (!u.accessKeyId) {
            throw new MdbError(
                `${label}.accessKeyId is empty (type is 's3') — set the access key id (${set("accessKeyId")} …)`,
                "DESTINATION_ACCESS_KEY_REQUIRED",
            );
        }
        return {
            index,
            type: "s3",
            s3: {
                bucket: u.bucket,
                region: u.region || "us-east-1",
                endpoint: u.endpoint,
                accessKeyId: u.accessKeyId,
                secretAccessKey: u.secretAccessKey,
                prefix: u.prefix,
                forcePathStyle: u.forcePathStyle,
            },
        };
    }

    throw new MdbError(
        `Unknown ${label}.type '${String((u as { type?: unknown }).type)}' — expected sftp or s3`,
        "DESTINATION_INVALID",
    );
}

/** The settings of every destination of the config (`[]` when none is configured). */
export function destinationSettings(config: MdbConfig): DestinationSettings[] {
    return config.backup.destination.map((_, index) => destinationSettingsAt(config, index));
}

/** A printable destination — `sftp://user@host:22/dir` or `s3://bucket/prefix`. */
export function destinationTargetAt(dest: DestinationConfig, index = 0): string {
    if (dest.type === "sftp") {
        if (!dest.host || !dest.user) return `sftp (${dest.host || "no host"})`;
        return `sftp://${dest.user}@${dest.host}:${dest.port || 22}${dest.directory}`;
    }
    if (dest.type === "s3") {
        if (!dest.bucket) return "s3 (no bucket)";
        const base = dest.endpoint ? dest.endpoint.replace(/^https?:\/\//, "") : "s3";
        return `s3://${dest.bucket}/${dest.prefix}  (${base})`;
    }
    return `destination[${index}]`;
}

/** The printable target of destination `index` (default: the first) — `none` when there is none. */
export function destinationTarget(config: MdbConfig, index = 0): string {
    const dest = config.backup.destination[index];
    return dest ? destinationTargetAt(dest, index) : "none";
}

/** Every destination target of the config, in order. */
export function destinationTargets(config: MdbConfig): string[] {
    return config.backup.destination.map((dest, i) => destinationTargetAt(dest, i));
}

// ── SFTP ─────────────────────────────────────────────────────────────────────

/** `sftp://user@host:port/directory/file` — what the journal records. */
export function sftpArchiveUrl(config: MdbConfig, name = "", index = 0): string {
    return `${destinationTarget(config, index)}${name ? `/${name}` : ""}`;
}

/**
 * The `sftp` command that writes `localFile` into the remote directory.
 *
 * A batch on stdin (a heredoc — the same shape as the other plan steps):
 * `-mkdir` creates the remote directory (ignored when it is already there),
 * then `put "<local>" "<remote>/<name>"`. With a password and no key, the
 * command runs under `sshpass -e` (the password travels in `SSHPASS`).
 */
export function sftpPutCommand(config: MdbConfig, localFile: string, index = 0): string {
    const settings = destinationSettingsAt(config, index);
    if (settings.type !== "sftp") {
        throw new MdbError(`backup.destination[${index}].type is not 'sftp' — nothing to send over sftp`, "DESTINATION_INVALID");
    }
    const { sftp } = settings;
    const name = basename(localFile);
    const remote = `${sftp.directory}/${name}`;
    const args = ["sftp", "-b", "-", "-P", String(sftp.port)];
    if (sftp.identityFile) args.push("-i", shellQuote(sftp.identityFile));
    // `user` (sshuser) and `host` (host) are validated at config time — no shell metacharacter can reach this line
    const command = `${sftp.password && !sftp.identityFile ? "sshpass -e " : ""}${args.join(" ")} ${sftp.user}@${sftp.host}`;
    const batch = [`-mkdir "${sftp.directory}"`, `put "${localFile}" "${remote}"`].join("\n");
    return `${command} <<'EOF'\n${batch}\nEOF`;
}

// ── S3 (AWS Signature V4) ────────────────────────────────────────────────────

/** URI-encode one path segment the way AWS SigV4 expects (RFC 3986). */
export function awsUriEncode(value: string): string {
    return encodeURIComponent(value).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

/** `mdb/` + `mdb-….archive.gz` → `mdb/mdb-….archive.gz` (the prefix gets a trailing slash). */
export function s3ObjectKey(dest: DestinationConfig, name: string): string {
    const prefix = dest.prefix.replace(/^\/+/, "");
    return `${prefix && !prefix.endsWith("/") ? `${prefix}/` : prefix}${name}`;
}

/** The URL + Host of the object, for AWS (virtual-hosted or path style) or a custom endpoint. */
export function s3ObjectUrl(dest: DestinationConfig, key: string): { url: string; host: string; path: string } {
    const u = dest;
    const encoded = key.split("/").map(awsUriEncode).join("/");
    if (u.endpoint) {
        // an S3-compatible endpoint (MinIO, Ceph, R2…) — path style: <endpoint>/<bucket>/<key>
        const base = u.endpoint.replace(/\/+$/, "");
        const path = `/${awsUriEncode(u.bucket)}/${encoded}`;
        const host = base.replace(/^https?:\/\//, "").split("/")[0]!;
        return { url: `${base}${path}`, host, path };
    }
    const region = u.region || "us-east-1";
    if (u.forcePathStyle) {
        const host = `s3.${region}.amazonaws.com`;
        const path = `/${awsUriEncode(u.bucket)}/${encoded}`;
        return { url: `https://${host}${path}`, host, path };
    }
    const host = `${u.bucket}.s3.${region}.amazonaws.com`;
    const path = `/${encoded}`;
    return { url: `https://${host}${path}`, host, path };
}

const hex = (bytes: Uint8Array | string): string =>
    typeof bytes === "string" ? Buffer.from(bytes).toString("hex") : Buffer.from(bytes).toString("hex");

const sha256Hex = (data: string | Uint8Array): string => {
    const h = new Bun.CryptoHasher("sha256");
    h.update(typeof data === "string" ? new TextEncoder().encode(data) : data);
    return h.digest("hex");
};

const hmac = (key: Uint8Array | string, data: string): Uint8Array => {
    const h = new Bun.CryptoHasher("sha256", typeof key === "string" ? new TextEncoder().encode(key) : key);
    h.update(data);
    return h.digest();
};

/** `AWS4` + secret → the signing key of a date / region / service (`AWS4-HMAC-SHA256`). */
export function s3SigningKey(secretAccessKey: string, dateStamp: string, region: string, service = "s3"): string {
    const kDate = hmac(`AWS4${secretAccessKey}`, dateStamp);
    const kRegion = hmac(kDate, region);
    const kService = hmac(kRegion, service);
    const kSigning = hmac(kService, "aws4_request");
    return hex(kSigning);
}

export type S3SignInput = {
    method: string;
    host: string;
    /** The already URI-encoded path (`/bucket/key`). */
    path: string;
    region: string;
    accessKeyId: string;
    secretAccessKey: string;
    /** Hex sha256 of the body (`e3b0c442…` for an empty body). */
    payloadHash: string;
    /** `20261224T120000Z` — defaults to now. */
    amzDate?: string;
};

/** The SigV4 headers of a request: `x-amz-date`, `x-amz-content-sha256` and `authorization`. */
export function s3Sign(input: S3SignInput): { headers: Record<string, string>; amzDate: string; signature: string } {
    const amzDate = input.amzDate ?? new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
    const dateStamp = amzDate.slice(0, 8);
    const scope = `${dateStamp}/${input.region}/s3/aws4_request`;
    const canonicalHeaders = `host:${input.host}\nx-amz-content-sha256:${input.payloadHash}\nx-amz-date:${amzDate}\n`;
    const signedHeaders = "host;x-amz-content-sha256;x-amz-date";
    const canonicalRequest = [input.method.toUpperCase(), input.path, "", canonicalHeaders, signedHeaders, input.payloadHash].join("\n");
    const stringToSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha256Hex(canonicalRequest)].join("\n");
    const signingKey = s3SigningKey(input.secretAccessKey, dateStamp, input.region);
    const signature = hex(hmac(signingKey, stringToSign));
    const authorization =
        `AWS4-HMAC-SHA256 Credential=${input.accessKeyId}/${scope}, ` +
        `SignedHeaders=${signedHeaders}, Signature=${signature}`;
    return {
        headers: { "x-amz-date": amzDate, "x-amz-content-sha256": input.payloadHash, authorization },
        amzDate,
        signature,
    };
}

/** Streaming sha256 of a file — the payload hash of a signed S3 PUT. */
export async function sha256File(file: string): Promise<string> {
    const hasher = new Bun.CryptoHasher("sha256");
    for await (const chunk of Bun.file(file).stream()) hasher.update(chunk);
    return hasher.digest("hex");
}

// ── credentials (config → env → OS secret store) ─────────────────────────────

const SECRET_VALUE = (dest: DestinationConfig, env: Record<string, string | undefined>, key: "password" | "secretAccessKey"): Promise<string> =>
    (async () => {
        if (key === "password") {
            return dest.password || env.MDB_DESTINATION_PASSWORD || (await getSecret("destination.password")) || "";
        }
        return dest.secretAccessKey || env.MDB_S3_SECRET_ACCESS_KEY || (await getSecret("destination.secretAccessKey")) || "";
    })();

/** The credentials ONE destination does not carry — env, then the OS secret store. */
export async function resolveDestinationSecrets(
    dest: DestinationConfig,
    env: Record<string, string | undefined> = process.env,
): Promise<{ password: string; secretAccessKey: string }> {
    return {
        password: await SECRET_VALUE(dest, env, "password"),
        secretAccessKey: await SECRET_VALUE(dest, env, "secretAccessKey"),
    };
}

// ── the runtime transfer ─────────────────────────────────────────────────────

export type SendResult = {
    index: number;
    type: "sftp" | "s3";
    /** `sftp://user@host:dir/name` or `s3://bucket/prefix/name` — the journal's `destination`. */
    target: string;
    bytes: number;
};

export type SendFailure = { index: number; code: string; message: string };

/** What `sendArchive` did: the destinations that received the file, and the ones that failed. */
export type SendSummary = { sent: SendResult[]; failed: SendFailure[] };

export type SendOptions = {
    env?: Record<string, string | undefined>;
    /** Inject a fetch (the tests) — default the global `fetch`. */
    fetch?: typeof fetch;
    /** Inject the command runner (sftp, the tests) — default `Bun.spawn`. */
    exec?: (command: string, env: Record<string, string | undefined>) => Promise<{ code: number; out: string }>;
    /** `--dry-run`: return the destinations without sending anything. */
    dryRun?: boolean;
    /** Send only that destination of the array (default: all of them). */
    index?: number;
};

async function defaultExec(command: string, env: Record<string, string | undefined>): Promise<{ code: number; out: string }> {
    const child = Bun.spawn(["bash", "-c", command], { stdout: "pipe", stderr: "pipe", env });
    const [out, err] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
    const code = await child.exited;
    return { code, out: `${out}${err}`.trim() };
}

/** Send `file` to ONE destination (already validated). */
async function sendOne(
    config: MdbConfig,
    settings: DestinationSettings,
    file: string,
    options: SendOptions,
): Promise<SendResult> {
    const env = options.env ?? process.env;
    const name = basename(file);
    const size = (await Bun.file(file).stat()).size;
    const index = settings.index;

    if (settings.type === "sftp") {
        const target = `${destinationTarget(config, index)}/${name}`;
        if (options.dryRun) return { index, type: "sftp", target, bytes: size };
        const command = sftpPutCommand(config, file, index);
        const runEnv: Record<string, string | undefined> = { ...env };
        if (settings.sftp.password && !settings.sftp.identityFile) runEnv.SSHPASS = settings.sftp.password;
        const exec = options.exec ?? defaultExec;
        const result = await exec(command, runEnv);
        if (result.code !== 0) {
            throw new MdbError(
                `SFTP send of ${file} failed (exit ${result.code}) — ${result.out || "sftp reported no detail"}`,
                "DESTINATION_FAILED",
            );
        }
        return { index, type: "sftp", target, bytes: size };
    }

    // S3
    const dest = config.backup.destination[index]!;
    const key = s3ObjectKey(dest, name);
    const { url, host, path } = s3ObjectUrl(dest, key);
    const target = `s3://${settings.s3.bucket}/${key}`;
    if (options.dryRun) return { index, type: "s3", target, bytes: size };

    const secretAccessKey = settings.s3.secretAccessKey || (await resolveDestinationSecrets(dest, env)).secretAccessKey;
    if (!secretAccessKey) {
        throw new MdbError(
            `backup.destination[${index}] is 's3' but no secret access key is available — set backup.destination.${index}.secretAccessKey, ` +
                `MDB_S3_SECRET_ACCESS_KEY (in /etc/mdb/backup.env for the timer) or \`mdb secret set destination.secretAccessKey\``,
            "DESTINATION_SECRET_REQUIRED",
        );
    }
    const payloadHash = await sha256File(file);
    const signed = s3Sign({
        method: "PUT",
        host,
        path,
        region: settings.s3.region,
        accessKeyId: settings.s3.accessKeyId,
        secretAccessKey,
        payloadHash,
    });
    const doFetch = options.fetch ?? fetch;
    let response: Response;
    try {
        response = await doFetch(url, {
            method: "PUT",
            headers: { ...signed.headers, "content-length": String(size) },
            body: Bun.file(file),
        });
    } catch (err: any) {
        throw new MdbError(`S3 send of ${file} failed — ${err?.message ?? err}`, "DESTINATION_FAILED");
    }
    if (!response.ok) {
        const detail = await response.text().catch(() => "");
        throw new MdbError(
            `S3 send of ${file} failed (HTTP ${response.status}) — ${detail.slice(0, 400) || response.statusText}`,
            "DESTINATION_FAILED",
        );
    }
    return { index, type: "s3", target, bytes: size };
}

/**
 * Send one archive `file` to the configured destinations — every one of the
 * `backup.destination` array, or only `options.index` when given.
 *
 * - `sftp` — the `sftpPutCommand` batch (via `sshpass -e` with a password);
 * - `s3` — a signed `PUT` (AWS Signature V4) with the file streamed as the body.
 *
 * Every destination is attempted: a failure does not stop the others. The
 * summary lists what was sent and what failed (each failure carries its code —
 * `DESTINATION_SECRET_REQUIRED`, `DESTINATION_FAILED`…).
 */
export async function sendArchive(config: MdbConfig, file: string, options: SendOptions = {}): Promise<SendSummary> {
    if (!destinationEnabled(config)) {
        throw new MdbError("backup.destination is empty — no destination configured", "DESTINATION_INVALID");
    }
    const settings =
        options.index === undefined
            ? destinationSettings(config)
            : [destinationSettingsAt(config, options.index)];

    const summary: SendSummary = { sent: [], failed: [] };
    for (const one of settings) {
        try {
            summary.sent.push(await sendOne(config, one, file, options));
        } catch (err: any) {
            if (err instanceof MdbError) {
                summary.failed.push({ index: one.index, code: err.code, message: err.message });
            } else {
                summary.failed.push({ index: one.index, code: "DESTINATION_FAILED", message: String(err?.message ?? err) });
            }
        }
    }
    return summary;
}
