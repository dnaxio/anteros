import { describe, it, expect, afterAll } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultConfig, setConfigValue } from "../lib/config";
import { MdbError } from "../lib/errors";
import { mongodConf } from "../lib/mongodConf";
import { installPlan } from "../lib/install";
import { parseMongoVersion } from "../lib/versions";
import {
    TLS_DEFAULT_DIR,
    assertTlsDir,
    subjectAltName,
    tlsCaFile,
    tlsCertFile,
    tlsCommonName,
    tlsDays,
    tlsDirectory,
    tlsGenerateScript,
    tlsGenerateSteps,
    tlsHosts,
    tlsPaths,
} from "../lib/tls";

const dir = await mkdtemp(join(tmpdir(), "mdb-tls-"));
afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
});

describe("mdb tls generate — the simple path", () => {
    it("derives the directory, hosts and CN from the config — no flag needed", () => {
        const config = defaultConfig();
        expect(tlsDirectory(config)).toBe(TLS_DEFAULT_DIR);
        expect(tlsDirectory(config, "/srv/tls/")).toBe("/srv/tls");
        // bind_ip is 127.0.0.1 by default → it comes first, then the hostname, then localhost (deduped)
        expect(tlsHosts(config, undefined, "mongo1.example.net")).toEqual([
            "127.0.0.1",
            "mongo1.example.net",
            "localhost",
        ]);
        expect(tlsCommonName(config, undefined, "mongo1.example.net")).toBe("mongo1.example.net");
        expect(tlsDays(config)).toBe(3650);
    });

    it("hosts = bind_ip (0.0.0.0 / :: skipped) + replicaSet members + hostname + 127.0.0.1 + localhost", () => {
        const config = defaultConfig();
        config.mongod.bind_ip = "0.0.0.0";
        config.replicaSet.members = ["mongo2.example.net:27017", "[2001:db8::2]:27017"];
        expect(tlsHosts(config, undefined, "mongo1")).toEqual([
            "mongo2.example.net",
            "2001:db8::2",
            "mongo1",
            "127.0.0.1",
            "localhost",
        ]);

        config.mongod.bind_ip = "10.0.0.4,127.0.0.1";
        expect(tlsHosts(config, undefined, "mongo1")).toContain("10.0.0.4");

        // --host (advanced) replaces the derivation
        expect(tlsHosts(config, "a.example.net, 10.0.0.9:27017", "ignored")).toEqual(["a.example.net", "10.0.0.9"]);
    });

    it("subjectAltName tags IP literals as IP: and names as DNS:", () => {
        expect(subjectAltName(["mongo1.example.net", "127.0.0.1", "2001:db8::1"])).toBe(
            "DNS:mongo1.example.net,IP:127.0.0.1,IP:2001:db8::1",
        );
    });

    it("tls.generate = auto uses <tls.dir>/server.pem and <tls.dir>/ca.crt unless explicit paths", () => {
        const config = defaultConfig();
        config.tls.mode = "requireTLS";
        config.tls.generate = "auto";
        expect(tlsCertFile(config)).toBe("/etc/ssl/mongodb/server.pem");
        expect(tlsCaFile(config)).toBe("/etc/ssl/mongodb/ca.crt");

        config.tls.dir = "/srv/tls";
        expect(tlsCertFile(config)).toBe("/srv/tls/server.pem");
        // an explicit certificate still wins
        expect(tlsCertFile(config, "/x/y.pem")).toBe("/x/y.pem");
        config.tls.certificateKeyFile = "/explicit/server.pem";
        expect(tlsCertFile(config)).toBe("/explicit/server.pem");
    });

    it("validates the directory and the days", () => {
        expect(assertTlsDir("/etc/ssl/mongodb")).toBe("/etc/ssl/mongodb");
        for (const bad of ["etc/ssl", "/etc/../x", "/", "/etc/ssl;rm -rf /"]) {
            try {
                assertTlsDir(bad);
                throw new Error(`expected ${JSON.stringify(bad)} to be refused`);
            } catch (err) {
                expect(err).toBeInstanceOf(MdbError);
                expect((err as MdbError).code).toBe("TLS_DIR_INVALID");
            }
        }
        expect(tlsDays(defaultConfig(), "30")).toBe(30);
        for (const bad of ["0", "-1", "abc", "40000"]) {
            expect(() => tlsDays(defaultConfig(), bad)).toThrow();
        }
    });
});

describe("mdb tls generate — the openssl script", () => {
    const options = {
        dir: "/etc/ssl/mongodb",
        hosts: ["mongo1.example.net", "127.0.0.1"],
        cn: "mongo1.example.net",
        days: 3650,
    };

    it("generates the CA, the server certificate with a SAN and bundles cert + key into server.pem", () => {
        const script = tlsGenerateScript(options);
        expect(script).toContain("openssl genrsa -out '/etc/ssl/mongodb/ca.key' 4096");
        expect(script).toContain("openssl req -x509 -new -nodes -key '/etc/ssl/mongodb/ca.key'");
        expect(script).toContain("-subj '/CN=mdb-ca'");
        expect(script).toContain("printf 'subjectAltName=%s\\n' 'DNS:mongo1.example.net,IP:127.0.0.1' > server.ext");
        expect(script).toContain("openssl x509 -req -in server.csr -CA '/etc/ssl/mongodb/ca.crt'");
        expect(script).toContain("-subj '/CN=mongo1.example.net'");
        expect(script).toContain("cat '/etc/ssl/mongodb/server.crt' '/etc/ssl/mongodb/server.key' > '/etc/ssl/mongodb/server.pem'");
        expect(script).toContain("chmod 600 '/etc/ssl/mongodb/ca.key' '/etc/ssl/mongodb/server.key' '/etc/ssl/mongodb/server.pem'");
        // no client certificate unless asked
        expect(script).not.toContain("client.crt");
        expect(script).not.toContain("client.key");
    });

    it("--client adds the client certificate", () => {
        const script = tlsGenerateScript({ ...options, client: true });
        expect(script).toContain("openssl req -new -nodes -newkey rsa:2048 -keyout '/etc/ssl/mongodb/client.key'");
        expect(script).toContain("cat '/etc/ssl/mongodb/client.crt' '/etc/ssl/mongodb/client.key' > '/etc/ssl/mongodb/client.pem'");
    });

    it("guards an existing server.pem unless --force (and is a no-op with skipExisting)", () => {
        const guarded = tlsGenerateScript(options);
        expect(guarded).toContain("server.pem already exists — use --force to regenerate");
        expect(guarded).toContain("exit 17");

        const forced = tlsGenerateScript({ ...options, force: true });
        expect(forced).not.toContain("already exists");

        const auto = tlsGenerateScript({ ...options, skipExisting: true });
        expect(auto).toContain("if [ -f '/etc/ssl/mongodb/server.pem' ]; then exit 0; fi");
    });

    it("the dry-run steps are the same work as a plan (dir, ca, server, [client], perms)", () => {
        const steps = tlsGenerateSteps(options);
        expect(steps.map((s) => s.id)).toEqual(["tls-dir", "tls-ca", "tls-server", "tls-perms"]);
        expect(steps[0]!.command).toContain("sudo install -d -o mongodb -g mongodb -m 750 '/etc/ssl/mongodb'");
        expect(steps[2]!.title).toContain("SAN DNS:mongo1.example.net,IP:127.0.0.1");
        expect(tlsGenerateSteps({ ...options, client: true }).map((s) => s.id)).toEqual([
            "tls-dir",
            "tls-ca",
            "tls-server",
            "tls-client",
            "tls-perms",
        ]);
    });
});

describe("mdb tls generate — real openssl certificates", () => {
    it("produces a CA + a server certificate whose SAN is right (openssl verify)", async () => {
        const target = join(dir, "certs");
        const script = tlsGenerateScript({
            dir: target,
            hosts: ["mongo1.example.net", "127.0.0.1"],
            cn: "mongo1.example.net",
            days: 30,
            client: true,
        });
        const child = Bun.spawn(["bash", "-c", script], { stdout: "pipe", stderr: "pipe" });
        const code = await child.exited;
        expect(code).toBe(0);

        const paths = tlsPaths(target);
        expect(await Bun.file(paths.caCert).exists()).toBe(true);
        expect(await Bun.file(paths.serverPem).exists()).toBe(true);
        expect(await Bun.file(paths.clientPem).exists()).toBe(true);

        // the bundle is cert + key
        const pem = await Bun.file(paths.serverPem).text();
        expect(pem).toContain("BEGIN CERTIFICATE");
        expect(pem).toContain("PRIVATE KEY");

        // verify against the CA
        const verify = Bun.spawnSync(["openssl", "verify", "-CAfile", paths.caCert, paths.serverCert], { stdout: "pipe", stderr: "pipe" });
        expect(verify.exitCode).toBe(0);

        // SAN + CN
        const text = Bun.spawnSync(["openssl", "x509", "-in", paths.serverCert, "-noout", "-text"], { stdout: "pipe" }).stdout.toString();
        expect(text).toContain("DNS:mongo1.example.net");
        expect(text).toContain("IP Address:127.0.0.1");
        expect(text).toContain("CN=mongo1.example.net");
    });
});

describe("tls.generate = auto — the install plan", () => {
    it("adds a tls-certificates step before the mongod.conf step, idempotent", () => {
        const config = defaultConfig();
        config.tls.mode = "requireTLS";
        config.tls.generate = "auto";
        const platform = {
            family: "debian" as const,
            id: "debian",
            codename: "bookworm",
            arch: "amd64" as const,
            repoUrl: "https://repo.mongodb.org/apt/debian",
            component: "main" as const,
        };
        const plan = installPlan({ platform, version: parseMongoVersion("8.0"), config });
        const ids = plan.map((s) => s.id);
        expect(ids).toContain("tls-certificates");
        expect(ids.indexOf("tls-certificates")).toBeLessThan(ids.indexOf("mongod-conf"));
        const step = plan.find((s) => s.id === "tls-certificates")!;
        expect(step.command).toContain("sudo bash <<'EOF'");
        expect(step.command.trimEnd().endsWith("EOF")).toBe(true);
        expect(step.command).toContain("server.pem");
        expect(step.command).toContain("subjectAltName");
        // idempotent: an existing server.pem is left alone
        expect(step.command).toContain("then exit 0");
    });

    it("writes tls.certificateKeyFile = <dir>/server.pem and tls.caFile = <dir>/ca.crt in mongod.conf", () => {
        const config = defaultConfig();
        config.tls.mode = "requireTLS";
        config.tls.generate = "auto";
        const conf = mongodConf(config);
        expect(conf).toContain("certificateKeyFile: /etc/ssl/mongodb/server.pem");
        expect(conf).toContain("CAFile: /etc/ssl/mongodb/ca.crt");
    });

    it("refuses tls.generate = auto with tls.mode = disabled — TLS_MODE_REQUIRED", () => {
        const config = defaultConfig();
        config.tls.generate = "auto";
        try {
            mongodConf(config);
            throw new Error("expected TLS_MODE_REQUIRED");
        } catch (err) {
            expect(err).toBeInstanceOf(MdbError);
            expect((err as MdbError).code).toBe("TLS_MODE_REQUIRED");
        }
    });

    it("manual (the default) still needs tls.certificateKeyFile — TLS_CERT_REQUIRED", () => {
        const config = defaultConfig();
        config.tls.mode = "requireTLS";
        try {
            mongodConf(config);
            throw new Error("expected TLS_CERT_REQUIRED");
        } catch (err) {
            expect((err as MdbError).code).toBe("TLS_CERT_REQUIRED");
        }
    });

    it("tls.generate / tls.dir / tls.days go through the config round-trip and validation", () => {
        const config = defaultConfig();
        setConfigValue(config, "tls.generate", "auto");
        setConfigValue(config, "tls.dir", "/srv/tls");
        setConfigValue(config, "tls.days", "365");
        expect(config.tls.generate).toBe("auto");
        expect(config.tls.dir).toBe("/srv/tls");
        expect(config.tls.days).toBe(365);
        expect(() => setConfigValue(config, "tls.generate", "later")).toThrow();
        expect(() => setConfigValue(config, "tls.days", "0")).toThrow();
    });
});
