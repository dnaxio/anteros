import { describe, it, expect, afterAll } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile, chmod } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultConfig, defaultDestination, formatConfig, parseConfig, setConfigValue, getConfigValue, type DestinationConfig } from "../lib/config";
import { MdbError } from "../lib/errors";
import { validateConfig } from "../lib/validate";
import { runBackup } from "../lib/backup";
import { listBackupRuns } from "../lib/journal";
import {
    awsUriEncode,
    s3ObjectKey,
    s3ObjectUrl,
    s3SigningKey,
    s3Sign,
    sftpPutCommand,
    sendArchive,
    destinationSettings,
    destinationSettingsAt,
    destinationTarget,
    destinationTargets,
} from "../lib/destination";

const tmp = await mkdtemp(join(tmpdir(), "mdb-destination-"));
afterAll(async () => {
    await rm(tmp, { recursive: true, force: true });
});

function sftpDest(): DestinationConfig {
    return {
        ...defaultDestination(),
        type: "sftp",
        host: "backup.example.net",
        port: 22,
        user: "mdb",
        identityFile: "",
        password: "",
        directory: "/srv/backups/mdb",
        bucket: "",
        region: "us-east-1",
        endpoint: "",
        accessKeyId: "",
        secretAccessKey: "",
        prefix: "mdb/",
        forcePathStyle: false,
    };
}

function s3Dest(): DestinationConfig {
    return {
        ...sftpDest(),
        type: "s3",
        host: "",
        user: "",
        directory: "",
        bucket: "my-mongo-backups",
        region: "eu-west-3",
        accessKeyId: "AKIAEXAMPLE",
        secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY",
    };
}

function sftpConfig() {
    const config = defaultConfig();
    config.backup.destination = [sftpDest()];
    return config;
}

function s3Config() {
    const config = defaultConfig();
    config.backup.destination = [s3Dest()];
    return config;
}

describe("backup.destination — an array of destinations (SFTP / S3)", () => {
    it("defaults to an empty array — nothing is sent", () => {
        const config = defaultConfig();
        expect(config.backup.destination).toEqual([]);
        expect(formatConfig(config)).toContain('"destination": []');
    });

    it("round-trips two destinations (sftp + s3) through JSON", () => {
        const config = defaultConfig();
        config.backup.destination = [sftpDest(), s3Dest()];
        config.backup.destination[1]!.prefix = "prod/mongo/";
        config.backup.destination[1]!.forcePathStyle = true;
        const back = parseConfig(formatConfig(config));
        expect(back.backup.destination).toEqual(config.backup.destination);
    });

    it("reads the TOML forms: [[backup.destination]] array of tables, and the legacy single [backup.destination]", () => {
        const array = parseConfig(`
[[backup.destination]]
type = "sftp"
host = "backup.example.net"
user = "mdb"
directory = "/srv/backups"

[[backup.destination]]
type = "s3"
bucket = "my-mongo-backups"
accessKeyId = "AKIAEXAMPLE"
`);
        expect(array.backup.destination).toHaveLength(2);
        expect(array.backup.destination[0]).toMatchObject({ type: "sftp", host: "backup.example.net", port: 22 });
        expect(array.backup.destination[1]).toMatchObject({ type: "s3", bucket: "my-mongo-backups", region: "us-east-1" });

        // a single table (the previous form) becomes one element
        const single = parseConfig(`
[backup.destination]
type = "sftp"
host = "backup.example.net"
user = "mdb"
directory = "/srv/backups"
`);
        expect(single.backup.destination).toHaveLength(1);
        expect(single.backup.destination[0]!.host).toBe("backup.example.net");

        // the old `type = "none"` object means "no destination"
        const none = parseConfig(JSON.stringify({ backup: { destination: { type: "none" } } }));
        expect(none.backup.destination).toEqual([]);
    });

    it("set/get the dotted path backup.destination.<index>.<field>, creating elements in order", () => {
        const config = defaultConfig();
        setConfigValue(config, "backup.destination.0.type", "sftp");
        setConfigValue(config, "backup.destination.0.host", "backup.example.net");
        setConfigValue(config, "backup.destination.0.user", "mdb");
        setConfigValue(config, "backup.destination.0.directory", "/srv/backups/mdb");
        expect(config.backup.destination).toHaveLength(1);

        setConfigValue(config, "backup.destination.1.type", "s3");
        setConfigValue(config, "backup.destination.1.bucket", "my-mongo-backups");
        setConfigValue(config, "backup.destination.1.accessKeyId", "AKIAEXAMPLE");
        setConfigValue(config, "backup.destination.1.region", "eu-west-3");
        expect(config.backup.destination).toHaveLength(2);
        expect(config.backup.destination[1]).toMatchObject({ type: "s3", bucket: "my-mongo-backups", region: "eu-west-3" });

        expect(getConfigValue(config, "backup.destination.0.host")).toBe("backup.example.net");
        expect(getConfigValue(config, "backup.destination.1.bucket")).toBe("my-mongo-backups");
        expect(getConfigValue(config, "backup.destination.2.host")).toBeUndefined();
        expect((getConfigValue(config, "backup.destination") as DestinationConfig[]).length).toBe(2);
    });

    it("refuses an index gap, an unknown field, a bad type and a bad value", () => {
        const config = defaultConfig();
        try {
            setConfigValue(config, "backup.destination.1.host", "x.example.net");
            throw new Error("expected an index-gap error");
        } catch (err) {
            expect((err as MdbError).code).toBe("CONFIG_INVALID");
            expect((err as MdbError).message).toContain("index 1 skips index 0");
        }

        setConfigValue(config, "backup.destination.0.type", "s3");
        expect(() => setConfigValue(config, "backup.destination.0.nope", "x")).toThrow(/Unknown config key/);
        expect(() => setConfigValue(config, "backup.destination.0.type", "ftp")).toThrow(/must be one of sftp, s3/);
        expect(() => setConfigValue(config, "backup.destination.0.bucket", "My_Bucket")).toThrow(/S3 bucket/);
        expect(() => setConfigValue(config, "backup.destination.x.type", "s3")).toThrow(/Unknown config key/);

        setConfigValue(config, "backup.destination.0.region", "eu-west-3");
        expect(() => setConfigValue(config, "backup.destination.0.region", "EU WEST")).toThrow(/AWS region/);
        setConfigValue(config, "backup.destination.0.endpoint", "http://127.0.0.1:9000/");
        expect(config.backup.destination[0]!.endpoint).toBe("http://127.0.0.1:9000");
        expect(() => setConfigValue(config, "backup.destination.0.endpoint", "ftp://nope")).toThrow(/http\(s\) URL/);
        setConfigValue(config, "backup.destination.0.prefix", "/prod/mongo/");
        expect(config.backup.destination[0]!.prefix).toBe("prod/mongo/");
        expect(() => setConfigValue(config, "backup.destination.0.prefix", "bad prefix")).toThrow(/key prefix/);
    });

    it("accepts the whole array (or one destination object) as JSON on `backup.destination`", () => {
        const config = defaultConfig();
        setConfigValue(
            config,
            "backup.destination",
            JSON.stringify([{ type: "sftp", host: "backup.example.net", user: "mdb", directory: "/srv/backups" }, { type: "s3", bucket: "bucket-one", accessKeyId: "A" }]),
        );
        expect(config.backup.destination).toHaveLength(2);

        setConfigValue(config, "backup.destination.0", JSON.stringify({ type: "s3", bucket: "only", accessKeyId: "A" }));
        expect(config.backup.destination[0]).toMatchObject({ type: "s3", bucket: "only" });

        // an empty array clears them; a single object adds one
        setConfigValue(config, "backup.destination", "[]");
        expect(config.backup.destination).toEqual([]);
        setConfigValue(config, "backup.destination", JSON.stringify({ type: "sftp", host: "h.example.net", user: "u", directory: "/d" }));
        expect(config.backup.destination).toHaveLength(1);
    });

    it("destinationSettingsAt names the missing field AND its index — SFTP", () => {
        const config = defaultConfig();
        config.backup.destination = [sftpDest()];
        config.backup.destination[0]!.host = "";
        try {
            destinationSettings(config);
            throw new Error("expected DESTINATION_HOST_REQUIRED");
        } catch (err) {
            expect((err as MdbError).code).toBe("DESTINATION_HOST_REQUIRED");
            expect((err as MdbError).message).toContain("backup.destination[0].host");
        }
        config.backup.destination[0]!.host = "backup.example.net";
        config.backup.destination[0]!.user = "";
        expect(() => destinationSettings(config)).toThrow(/DESTINATION_USER_REQUIRED|user is empty/);
        try {
            destinationSettings(config);
        } catch (err) {
            expect((err as MdbError).code).toBe("DESTINATION_USER_REQUIRED");
        }
        config.backup.destination[0]!.user = "mdb";
        config.backup.destination[0]!.directory = "";
        try {
            destinationSettings(config);
        } catch (err) {
            expect((err as MdbError).code).toBe("DESTINATION_DIRECTORY_REQUIRED");
        }
        config.backup.destination[0]!.directory = "/srv/backups/mdb/";
        const settings = destinationSettings(config);
        expect(settings[0]!.type).toBe("sftp");
        if (settings[0]!.type === "sftp") expect(settings[0]!.sftp.directory).toBe("/srv/backups/mdb");
    });

    it("destinationSettingsAt names the missing field AND its index — S3", () => {
        const config = s3Config();
        config.backup.destination[0]!.bucket = "";
        try {
            destinationSettings(config);
            throw new Error("expected DESTINATION_BUCKET_REQUIRED");
        } catch (err) {
            expect((err as MdbError).code).toBe("DESTINATION_BUCKET_REQUIRED");
            expect((err as MdbError).message).toContain("backup.destination[0].bucket");
        }
        config.backup.destination[0]!.bucket = "my-mongo-backups";
        config.backup.destination[0]!.accessKeyId = "";
        try {
            destinationSettings(config);
        } catch (err) {
            expect((err as MdbError).code).toBe("DESTINATION_ACCESS_KEY_REQUIRED");
        }
        config.backup.destination[0]!.accessKeyId = "AKIAEXAMPLE";
        expect(destinationSettingsAt(config, 0)).toMatchObject({ index: 0, type: "s3", s3: { bucket: "my-mongo-backups", region: "eu-west-3" } });
    });

    it("destinationTarget / destinationTargets print every destination", () => {
        expect(destinationTarget(defaultConfig())).toBe("none");
        expect(destinationTarget(sftpConfig())).toBe("sftp://mdb@backup.example.net:22/srv/backups/mdb");
        expect(destinationTarget(s3Config())).toBe("s3://my-mongo-backups/mdb/  (s3)");

        const config = defaultConfig();
        config.backup.destination = [sftpDest(), s3Dest()];
        expect(destinationTargets(config)).toEqual([
            "sftp://mdb@backup.example.net:22/srv/backups/mdb",
            "s3://my-mongo-backups/mdb/  (s3)",
        ]);
        expect(destinationTarget(config, 1)).toBe("s3://my-mongo-backups/mdb/  (s3)");
        expect(destinationTarget(config, 5)).toBe("none");
    });

    it("config validate reports the missing fields of EVERY destination", () => {
        const config = defaultConfig();
        config.backup.destination = [sftpDest(), s3Dest()];
        config.backup.destination[0]!.host = "";
        config.backup.destination[1]!.bucket = "";
        const codes = validateConfig(config)
            .filter((i) => i.code.startsWith("DESTINATION_"))
            .map((i) => i.code);
        expect(codes).toContain("DESTINATION_HOST_REQUIRED");
        expect(codes).toContain("DESTINATION_BUCKET_REQUIRED");

        config.backup.destination[0]!.host = "backup.example.net";
        config.backup.destination[1]!.bucket = "my-mongo-backups";
        expect(validateConfig(config).filter((i) => i.code.startsWith("DESTINATION_"))).toEqual([]);
    });
});

describe("destination — SFTP command", () => {
    it("batches a -mkdir and a put over stdin, with the port and the user", () => {
        const command = sftpPutCommand(sftpConfig(), "/var/backups/mdb/mdb-2026-12-24_03-00-00.archive.gz");
        expect(command).toContain("sftp -b - -P 22 mdb@backup.example.net <<'EOF'");
        expect(command).toContain('-mkdir "/srv/backups/mdb"');
        expect(command).toContain('put "/var/backups/mdb/mdb-2026-12-24_03-00-00.archive.gz" "/srv/backups/mdb/mdb-2026-12-24_03-00-00.archive.gz"');
        expect(command.trimEnd().endsWith("EOF")).toBe(true);
        expect(command).not.toContain("sshpass");
    });

    it("uses -i with an identity file, sshpass -e with a password and no key", () => {
        const config = sftpConfig();
        config.backup.destination[0]!.identityFile = "/root/.ssh/backup_ed25519";
        expect(sftpPutCommand(config, "/a/b.gz")).toContain("sftp -b - -P 22 -i '/root/.ssh/backup_ed25519' mdb@backup.example.net");

        config.backup.destination[0]!.identityFile = "";
        config.backup.destination[0]!.password = "s3cret";
        expect(sftpPutCommand(config, "/a/b.gz")).toContain("sshpass -e sftp -b - -P 22 mdb@backup.example.net");
        // the password never lands on the command line
        expect(sftpPutCommand(config, "/a/b.gz")).not.toContain("s3cret");
    });

    it("refuses when that destination is not sftp, or does not exist", () => {
        expect(() => sftpPutCommand(defaultConfig(), "/a/b.gz")).toThrow(/backup\.destination\[0\]/);
        expect(() => sftpPutCommand(s3Config(), "/a/b.gz")).toThrow(/not 'sftp'/);
    });
});

describe("destination — S3 (SigV4)", () => {
    it("builds the object key from the prefix", () => {
        const dest = s3Dest();
        expect(s3ObjectKey(dest, "mdb-a.archive.gz")).toBe("mdb/mdb-a.archive.gz");
        dest.prefix = "prod/mongo";
        expect(s3ObjectKey(dest, "x.gz")).toBe("prod/mongo/x.gz");
        dest.prefix = "";
        expect(s3ObjectKey(dest, "x.gz")).toBe("x.gz");
    });

    it("builds the URL: virtual-hosted, path style, custom endpoint", () => {
        const dest = s3Dest();
        const virtual = s3ObjectUrl(dest, "mdb/a.gz");
        expect(virtual.url).toBe("https://my-mongo-backups.s3.eu-west-3.amazonaws.com/mdb/a.gz");
        expect(virtual.host).toBe("my-mongo-backups.s3.eu-west-3.amazonaws.com");
        expect(virtual.path).toBe("/mdb/a.gz");

        dest.forcePathStyle = true;
        const pathStyle = s3ObjectUrl(dest, "mdb/a.gz");
        expect(pathStyle.url).toBe("https://s3.eu-west-3.amazonaws.com/my-mongo-backups/mdb/a.gz");
        expect(pathStyle.host).toBe("s3.eu-west-3.amazonaws.com");
        expect(pathStyle.path).toBe("/my-mongo-backups/mdb/a.gz");

        dest.endpoint = "http://127.0.0.1:9000";
        const custom = s3ObjectUrl(dest, "mdb/a.gz");
        expect(custom.url).toBe("http://127.0.0.1:9000/my-mongo-backups/mdb/a.gz");
        expect(custom.host).toBe("127.0.0.1:9000");
        expect(custom.path).toBe("/my-mongo-backups/mdb/a.gz");
    });

    it("URI-encodes a key the AWS way", () => {
        expect(awsUriEncode("a b/c(d)*")).toBe("a%20b%2Fc%28d%29%2A");
        expect(awsUriEncode("mdb-2026-12-24_03-00-00.archive.gz")).toBe("mdb-2026-12-24_03-00-00.archive.gz");
        expect(s3ObjectUrl(s3Dest(), "mdb/x y.gz").path).toBe("/mdb/x%20y.gz");
    });

    it("derives the signing key — the AWS documentation vector", () => {
        // AWS SigV4 docs: secret wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY, 20150830, us-east-1, iam
        expect(s3SigningKey("wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY", "20150830", "us-east-1", "iam")).toBe(
            "c4afb1cc5771d871763a393e44b703571b55cc28424d1a5e86da6ed3c154a4b9",
        );
    });

    it("signs a PUT — deterministic headers, the Credential scope, 64 hex chars", () => {
        const input = {
            method: "PUT",
            host: "my-mongo-backups.s3.eu-west-3.amazonaws.com",
            path: "/mdb/a.gz",
            region: "eu-west-3",
            accessKeyId: "AKIAEXAMPLE",
            secretAccessKey: "secret",
            payloadHash: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
            amzDate: "20261224T120000Z",
        };
        const signed = s3Sign(input);
        expect(signed.headers["x-amz-date"]).toBe("20261224T120000Z");
        expect(signed.headers["x-amz-content-sha256"]).toBe(input.payloadHash);
        expect(signed.headers.authorization).toMatch(
            /^AWS4-HMAC-SHA256 Credential=AKIAEXAMPLE\/20261224\/eu-west-3\/s3\/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=[0-9a-f]{64}$/,
        );
        expect(s3Sign(input).signature).toBe(signed.signature);
        // another payload → another signature
        expect(s3Sign({ ...input, payloadHash: "00" }).signature).not.toBe(signed.signature);
    });
});

describe("destination — sendArchive", () => {
    async function archive(name = "mdb-2026-12-24_03-00-00.archive.gz"): Promise<string> {
        const dir = join(tmp, "archives");
        await mkdir(dir, { recursive: true });
        const file = join(dir, name);
        await writeFile(file, "fake archive");
        return file;
    }

    it("dry-run returns the targets and sends nothing — sftp and s3", async () => {
        const file = await archive();
        const sftp = await sendArchive(sftpConfig(), file, { dryRun: true });
        expect(sftp.failed).toEqual([]);
        expect(sftp.sent).toEqual([
            { index: 0, type: "sftp", target: "sftp://mdb@backup.example.net:22/srv/backups/mdb/mdb-2026-12-24_03-00-00.archive.gz", bytes: 12 },
        ]);

        const s3 = await sendArchive(s3Config(), file, { dryRun: true });
        expect(s3.sent).toEqual([
            { index: 0, type: "s3", target: "s3://my-mongo-backups/mdb/mdb-2026-12-24_03-00-00.archive.gz", bytes: 12 },
        ]);
    });

    it("sends to EVERY destination of the array — sftp then s3", async () => {
        const file = await archive();
        const config = defaultConfig();
        config.backup.destination = [sftpDest(), { ...s3Dest(), secretAccessKey: "" }];
        const calls: string[] = [];
        const summary = await sendArchive(config, file, {
            env: { MDB_S3_SECRET_ACCESS_KEY: "from-env" },
            exec: async (command) => {
                calls.push(command);
                return { code: 0, out: "" };
            },
            fetch: (async (url: any) => {
                calls.push(`PUT ${url}`);
                return new Response("", { status: 200 });
            }) as unknown as typeof fetch,
        });
        expect(summary.failed).toEqual([]);
        expect(summary.sent.map((r) => r.target)).toEqual([
            "sftp://mdb@backup.example.net:22/srv/backups/mdb/mdb-2026-12-24_03-00-00.archive.gz",
            "s3://my-mongo-backups/mdb/mdb-2026-12-24_03-00-00.archive.gz",
        ]);
        expect(calls[0]).toContain("sftp -b - -P 22 mdb@backup.example.net");
        expect(calls[1]).toBe("PUT https://my-mongo-backups.s3.eu-west-3.amazonaws.com/mdb/mdb-2026-12-24_03-00-00.archive.gz");
        expect(summary.sent[1]!.index).toBe(1);
    });

    it("a failure on one destination does not stop the other — the summary lists it with its index", async () => {
        const file = await archive();
        const config = defaultConfig();
        config.backup.destination = [s3Dest(), sftpDest()];
        const summary = await sendArchive(config, file, {
            env: {},
            fetch: (async () => new Response("AccessDenied", { status: 403 })) as unknown as typeof fetch,
            exec: async () => ({ code: 0, out: "" }),
        });
        expect(summary.sent.map((r) => r.index)).toEqual([1]);
        expect(summary.failed).toEqual([{ index: 0, code: "DESTINATION_FAILED", message: expect.stringContaining("HTTP 403") }]);
    });

    it("sftp: runs the batch, feeds SSHPASS in the env for a password, failure → failed with DESTINATION_FAILED", async () => {
        const file = await archive();
        const config = sftpConfig();
        config.backup.destination[0]!.password = "s3cret";
        let seen = { command: "", env: {} as Record<string, string | undefined> };
        const ok = await sendArchive(config, file, {
            env: { PATH: "/usr/bin" },
            exec: async (command, env) => {
                seen = { command, env };
                return { code: 0, out: "" };
            },
        });
        expect(ok.failed).toEqual([]);
        expect(ok.sent[0]!.type).toBe("sftp");
        expect(seen.command).toContain("sshpass -e sftp");
        expect(seen.command).toContain('put "');
        expect(seen.env.SSHPASS).toBe("s3cret");
        expect(seen.command).not.toContain("s3cret");

        const ko = await sendArchive(config, file, { env: {}, exec: async () => ({ code: 1, out: "Connection refused" }) });
        expect(ko.sent).toEqual([]);
        expect(ko.failed[0]).toMatchObject({ index: 0, code: "DESTINATION_FAILED" });
        expect(ko.failed[0]!.message).toContain("Connection refused");
    });

    it("s3: PUTs the signed request and reports the s3:// target", async () => {
        const file = await archive();
        let seen: { url: string; init: RequestInit } | null = null;
        const fakeFetch = (async (url: any, init: any) => {
            seen = { url: String(url), init };
            return new Response("", { status: 200 });
        }) as unknown as typeof fetch;

        const summary = await sendArchive(s3Config(), file, { env: {}, fetch: fakeFetch });
        expect(summary.failed).toEqual([]);
        expect(summary.sent[0]!.target).toBe("s3://my-mongo-backups/mdb/mdb-2026-12-24_03-00-00.archive.gz");
        expect(seen!.url).toBe("https://my-mongo-backups.s3.eu-west-3.amazonaws.com/mdb/mdb-2026-12-24_03-00-00.archive.gz");
        expect(seen!.init.method).toBe("PUT");
        const headers = seen!.init.headers as Record<string, string>;
        expect(headers.authorization).toContain("AWS4-HMAC-SHA256 Credential=AKIAEXAMPLE/");
        expect(headers["x-amz-content-sha256"]).toMatch(/^[0-9a-f]{64}$/);
        expect(headers["x-amz-date"]).toMatch(/^\d{8}T\d{6}Z$/);
        expect(headers["content-length"]).toBe("12");
    });

    it("s3: a missing secret → DESTINATION_SECRET_REQUIRED, an HTTP error → DESTINATION_FAILED", async () => {
        const file = await archive();
        const config = s3Config();
        config.backup.destination[0]!.secretAccessKey = "";
        const missing = await sendArchive(config, file, { env: {} });
        expect(missing.failed[0]).toMatchObject({ index: 0, code: "DESTINATION_SECRET_REQUIRED" });

        const rejecting = (async () => new Response("<Error>AccessDenied</Error>", { status: 403 })) as unknown as typeof fetch;
        const denied = await sendArchive(s3Config(), file, { env: {}, fetch: rejecting });
        expect(denied.failed[0]).toMatchObject({ index: 0, code: "DESTINATION_FAILED" });
    });

    it("refuses when no destination is configured", async () => {
        const file = await archive();
        await expect(sendArchive(defaultConfig(), file)).rejects.toMatchObject({ code: "DESTINATION_INVALID" });
    });
});

describe("destination — inside runBackup (before the retention)", () => {
    const fakeBin = join(tmp, "bin");
    const archiveDir = join(tmp, "archives-run");

    async function setupFakeBin(options: { sftpExit?: number } = {}) {
        await mkdir(fakeBin, { recursive: true });
        const dump = `#!/bin/bash
for a in "$@"; do
  case "$a" in
    --archive=*) f="\${a#--archive=}"; printf 'fake archive' > "$f";;
  esac
done
exit 0
`;
        await writeFile(join(fakeBin, "mongodump"), dump);
        await chmod(join(fakeBin, "mongodump"), 0o755);
        const sftp = `#!/bin/bash
echo "$@" >> ${JSON.stringify(join(fakeBin, "sftp.log"))}
cat > /dev/null
exit ${options.sftpExit ?? 0}
`;
        await writeFile(join(fakeBin, "sftp"), sftp);
        await chmod(join(fakeBin, "sftp"), 0o755);
        return { ...process.env, PATH: `${fakeBin}:${process.env.PATH}` };
    }

    it("sends with sftp, records the destination and applies the retention after", async () => {
        const env = await setupFakeBin();
        const config = sftpConfig();
        config.backup.enabled = true;
        config.backup.directory = archiveDir;
        config.backup.keep = 1;

        const path = join(tmp, "journal-destination.duckdb");
        const first = await runBackup(config, { at: new Date(2026, 11, 1, 3, 0, 0), journalPath: path, env });
        expect(first.destination).toBe("sftp://mdb@backup.example.net:22/srv/backups/mdb/mdb-2026-12-01_03-00-00.archive.gz");
        const second = await runBackup(config, { at: new Date(2026, 11, 8, 3, 0, 0), journalPath: path, env });
        expect(second.pruned).toHaveLength(1);

        const rows = await listBackupRuns({ path });
        expect(rows[0]!.destination).toBe("sftp://mdb@backup.example.net:22/srv/backups/mdb/mdb-2026-12-08_03-00-00.archive.gz");
        const log = await Bun.file(join(fakeBin, "sftp.log")).text();
        expect(log).toContain("-b - -P 22 mdb@backup.example.net");
    });

    it("two destinations → the journal records both targets, joined", async () => {
        const env = await setupFakeBin();
        const dir = join(tmp, "archives-two");
        const config = defaultConfig();
        config.backup.enabled = true;
        config.backup.directory = dir;
        config.backup.keep = 5;
        config.backup.destination = [sftpDest(), { ...s3Dest(), secretAccessKey: "s" }];

        const path = join(tmp, "journal-two.duckdb");
        const result = await runBackup(config, {
            at: new Date(2026, 11, 10, 3, 0, 0),
            journalPath: path,
            env,
            send: {
                fetch: (async () => new Response("", { status: 200 })) as unknown as typeof fetch,
            },
        });
        expect(result.destination).toBe(
            "sftp://mdb@backup.example.net:22/srv/backups/mdb/mdb-2026-12-10_03-00-00.archive.gz, " +
                "s3://my-mongo-backups/mdb/mdb-2026-12-10_03-00-00.archive.gz",
        );
        const rows = await listBackupRuns({ path });
        expect(rows[0]!.status).toBe("success");
        expect(rows[0]!.destination).toBe(result.destination);
    });

    it("a failed send fails the run, keeps the local archives and journals the error", async () => {
        await rm(join(fakeBin, "sftp.log"), { force: true });
        const env = await setupFakeBin({ sftpExit: 1 });
        const dir = join(tmp, "archives-fail");
        const config = sftpConfig();
        config.backup.enabled = true;
        config.backup.directory = dir;
        config.backup.keep = 1;
        await mkdir(dir, { recursive: true });
        // an older archive that the retention would have removed
        await writeFile(join(dir, "mdb-2020-01-01_03-00-00.archive.gz"), "old");

        const path = join(tmp, "journal-fail.duckdb");
        await expect(runBackup(config, { at: new Date(2026, 11, 9, 3, 0, 0), journalPath: path, env })).rejects.toMatchObject({
            code: "DESTINATION_FAILED",
        });
        // the old archive is still there (retention did not run)
        expect(await Bun.file(join(dir, "mdb-2020-01-01_03-00-00.archive.gz")).exists()).toBe(true);

        const rows = await listBackupRuns({ path });
        expect(rows[0]!.status).toBe("error");
        expect(rows[0]!.error).toContain("send failed — [0]");
        expect(rows[0]!.destination).toBeNull();
    });
});
