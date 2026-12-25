import { describe, it, expect } from "bun:test";
import { defaultConfig, parseConfig, setConfigValue } from "../lib/config";
import { MdbError } from "../lib/errors";
import { parseOsRelease, platformFrom } from "../lib/detect";
import { EDITIONS, parseEdition, parseMongoVersion } from "../lib/versions";
import { installCommand, installPlan, uninstallPlan } from "../lib/install";
import { encryptionBlock, encryptionKeyCommand, mongodConf } from "../lib/mongodConf";

const DEBIAN = platformFrom(parseOsRelease("ID=debian\nVERSION_CODENAME=bookworm\n"), "x64");
const UBUNTU = platformFrom(parseOsRelease("ID=ubuntu\nVERSION_CODENAME=noble\nUBUNTU_CODENAME=noble\n"), "x64");

describe("editions — MongoDB Community Edition vs Percona Server for MongoDB", () => {
    it("lists the series each edition publishes — 8.0 and 8.3 for both", () => {
        expect(EDITIONS.mongodb.series).toEqual(["8.0", "8.3"]);
        expect(EDITIONS.percona.series).toEqual(["8.0", "8.3"]);
    });

    it("parseEdition accepts the aliases and refuses anything else", () => {
        expect(parseEdition("percona")).toBe("percona");
        expect(parseEdition("PSMDB")).toBe("percona");
        expect(parseEdition("community")).toBe("mongodb");
        expect(() => parseEdition("mariadb")).toThrow(MdbError);
    });

    it("both editions accept the same two series: 8.0 and 8.3", () => {
        for (const edition of ["percona", "mongodb"] as const) {
            expect(parseMongoVersion("8.0", edition).series).toBe("8.0");
            expect(parseMongoVersion("8.3", edition).series).toBe("8.3");
            expect(parseMongoVersion("8", edition).series).toBe("8.0");
        }
    });

    it("no patch or Debian revision is selectable, whatever the edition", () => {
        for (const edition of ["percona", "mongodb"] as const) {
            for (const raw of ["8.0.40-17.bullseye", "8.0.40", "8.3.10-1.noble"]) {
                try {
                    parseMongoVersion(raw, edition);
                    throw new Error(`should have thrown for ${raw}`);
                } catch (err: any) {
                    expect(err.code).toBe("VERSION_INVALID");
                    expect(err.message).toContain("supported versions: 8.0, 8.3");
                }
            }
        }
    });

    it("switching edition in the config keeps the series valid", () => {
        const config = defaultConfig();
        setConfigValue(config, "install.edition", "percona");
        setConfigValue(config, "install.version", "8.3");
        expect(config.install.version).toBe("8.3");

        setConfigValue(config, "install.edition", "mongodb");
        expect(config.install.edition).toBe("mongodb");
        expect(config.install.version).toBe("8.3");
    });

    it("read a percona config from TOML (edition set before the version)", () => {
        const config = parseConfig(`
[install]
version = "8.3"
edition = "percona"
`);
        expect(config.install.edition).toBe("percona");
        expect(config.install.version).toBe("8.3");
    });
});

describe("Percona install plan", () => {
    it("installs percona-release, enables psmdb-80, installs percona-server-mongodb", () => {
        const config = defaultConfig();
        config.install.edition = "percona";
        config.install.version = "8.0";
        const plan = installPlan({ platform: DEBIAN, version: parseMongoVersion("8.0", "percona"), config });
        const byId = Object.fromEntries(plan.map((s) => [s.id, s.command]));

        expect(plan.map((s) => s.id)).toEqual([
            "prerequisites", "percona-release", "percona-repo", "apt-update", "install", "mongod-conf", "start",
        ]);
        expect(byId["prerequisites"]).toBe("sudo apt-get install -y gnupg curl wget lsb-release");
        expect(byId["percona-release"]).toBe(
            "wget https://repo.percona.com/apt/percona-release_latest.$(lsb_release -sc)_all.deb && sudo dpkg -i percona-release_latest.$(lsb_release -sc)_all.deb",
        );
        expect(byId["percona-repo"]).toBe("sudo percona-release enable psmdb-80 release");
        expect(byId["install"]).toBe("sudo apt-get install -y percona-server-mongodb");
        expect(byId["start"]).toContain("systemctl");
    });

    it("Percona 8.3 has no Ubuntu 20.04 build — UNSUPPORTED_OS", () => {
        const focal = platformFrom(parseOsRelease("ID=ubuntu\nVERSION_CODENAME=focal\nUBUNTU_CODENAME=focal\n"), "x64");
        expect(() => installPlan({ platform: focal, version: parseMongoVersion("8.0", "percona") })).not.toThrow();
        try {
            installPlan({ platform: focal, version: parseMongoVersion("8.3", "percona") });
            throw new Error("expected UNSUPPORTED_OS");
        } catch (err: any) {
            expect(err.code).toBe("UNSUPPORTED_OS");
            expect(err.message).toContain("ubuntu jammy/noble");
        }
    });

    it("Percona 8.3 is available on Debian 13 (trixie) — MongoDB Community is not", () => {
        const trixie = platformFrom(parseOsRelease("ID=debian\nVERSION_CODENAME=trixie\n"), "x64");
        expect(installPlan({ platform: trixie, version: parseMongoVersion("8.3", "percona") }).map((s) => s.id)).toContain("install");
        expect(() => installPlan({ platform: trixie, version: parseMongoVersion("8.3", "mongodb") })).toThrow(/UNSUPPORTED_OS|debian bookworm/);
    });

    it("enables psmdb-83 for the 8.3 series, on Debian and Ubuntu alike", () => {
        for (const platform of [DEBIAN, UBUNTU]) {
            const plan = installPlan({ platform, version: parseMongoVersion("8.3", "percona") });
            expect(plan.find((s) => s.id === "percona-repo")!.command).toBe("sudo percona-release enable psmdb-83 release");
        }
    });

    it("installs the Percona metapackage (latest of the series), components when shell/tools are off", () => {
        expect(installCommand(parseMongoVersion("8.3", "percona"))).toBe("sudo apt-get install -y percona-server-mongodb");

        const bare = installCommand(parseMongoVersion("8.3", "percona"), { shell: false, tools: false });
        expect(bare).toBe("sudo apt-get install -y percona-server-mongodb-server percona-server-mongodb-mongos");
        expect(bare).not.toContain("percona-server-mongodb-shell");
        expect(bare).not.toContain("percona-server-mongodb-tools");

        const noShell = installCommand(parseMongoVersion("8.0", "percona"), { shell: false, tools: true });
        expect(noShell).toBe(
            "sudo apt-get install -y percona-server-mongodb-server percona-server-mongodb-mongos percona-server-mongodb-tools",
        );
    });

    it("uninstall purges the Percona packages, the telemetry agent and the repository", () => {
        const plan = uninstallPlan({ version: parseMongoVersion("8.0", "percona"), dbpath: "/data/db" });
        expect(plan.map((s) => s.id)).toEqual(["stop", "purge", "telemetry", "repo", "release", "data"]);
        expect(plan[1]!.command).toBe("sudo apt-get purge -y 'percona-server-mongodb*'");
        expect(plan[2]!.command).toContain("percona-telemetry-agent");
        expect(plan[2]!.command).toContain("autoremove");
        expect(plan[3]!.command).toBe("sudo percona-release disable psmdb-80");
        expect(plan[4]!.command).toContain("apt-get purge -y percona-release");
    });
});

describe("encryption at rest — Percona Server for MongoDB", () => {
    it("is refused on MongoDB Community Edition", () => {
        const config = defaultConfig();
        config.encryption.enabled = true;
        try {
            mongodConf(config);
            throw new Error("should have thrown");
        } catch (err: any) {
            expect(err.code).toBe("ENCRYPTION_EDITION");
            expect(err.message).toContain("Percona Server for MongoDB");
        }
    });

    it("keyfile: security.enableEncryption + encryptionKeyFile", () => {
        const config = defaultConfig();
        config.install.edition = "percona";
        config.encryption.enabled = true;
        config.encryption.type = "keyfile";
        const yaml = mongodConf(config);
        expect(yaml).toContain("  enableEncryption: true");
        expect(yaml).toContain("  encryptionKeyFile: /etc/mongod-keyfile");
        expect(encryptionBlock(config)).toEqual({ enableEncryption: true, encryptionKeyFile: "/etc/mongod-keyfile" });
    });

    it("keyfile: the install plan creates the key file before writing the conf", () => {
        const config = defaultConfig();
        config.install.edition = "percona";
        config.encryption.enabled = true;
        const plan = installPlan({ platform: DEBIAN, version: parseMongoVersion("8.0", "percona"), config });
        const ids = plan.map((s) => s.id);
        expect(ids).toContain("encryption-key");
        expect(ids.indexOf("encryption-key")).toBeLessThan(ids.indexOf("mongod-conf"));
        expect(plan.find((s) => s.id === "encryption-key")!.command).toBe(encryptionKeyCommand(config));
        expect(encryptionKeyCommand(config)).toContain("openssl rand -base64 32");
        expect(encryptionKeyCommand(config)).toContain("chmod 600 /etc/mongod-keyfile");
        expect(encryptionKeyCommand(config)).toContain("chown mongodb:mongodb /etc/mongod-keyfile");
    });

    it("keyfile: the command never regenerates an existing key (a re-install keeps the data readable)", () => {
        const config = defaultConfig();
        config.install.edition = "percona";
        config.encryption.enabled = true;
        const cmd = encryptionKeyCommand(config);
        // guarded creation, like the replica set keyfile
        expect(cmd).toContain("test -s /etc/mongod-keyfile || openssl rand -base64 32 > /etc/mongod-keyfile");
        // the directory is created only when missing — /etc must keep its own mode
        expect(cmd).toContain("test -d /etc || install -d -o mongodb -g mongodb -m 700 /etc");
        expect(cmd.indexOf("install -d")).toBeLessThan(cmd.indexOf("openssl rand"));

        config.encryption.keyFile = "/var/lib/mdb/encryption.key";
        const custom = encryptionKeyCommand(config);
        expect(custom).toContain("test -d /var/lib/mdb || install -d -o mongodb -g mongodb -m 700 /var/lib/mdb");
        expect(custom).toContain("test -s /var/lib/mdb/encryption.key || openssl rand -base64 32 > /var/lib/mdb/encryption.key");
    });

    it("kmip: security.kmip block, required fields checked", () => {
        const config = defaultConfig();
        config.install.edition = "percona";
        config.encryption.enabled = true;
        config.encryption.type = "kmip";

        expect(() => mongodConf(config)).toThrow(/kmipServerName/);

        config.encryption.kmipServerName = "kmip.example.com";
        config.encryption.kmipClientCertificateFile = "/etc/ssl/kmip-client.pem";
        config.encryption.kmipServerCAFile = "/etc/ssl/kmip-ca.pem";
        expect(encryptionBlock(config)).toEqual({
            enableEncryption: true,
            kmip: {
                serverName: "kmip.example.com",
                port: 5696,
                serverCAFile: "/etc/ssl/kmip-ca.pem",
                clientCertificateFile: "/etc/ssl/kmip-client.pem",
            },
        });
        const yaml = mongodConf(config);
        expect(yaml).toContain("  kmip:");
        expect(yaml).toContain("    serverName: kmip.example.com");
        expect(yaml).toContain("    port: 5696");
        expect(yaml).toContain("    clientCertificateFile: /etc/ssl/kmip-client.pem");
    });

    it("vault: security.vault block (KV v2), required fields checked", () => {
        const config = defaultConfig();
        config.install.edition = "percona";
        config.encryption.enabled = true;
        config.encryption.type = "vault";

        expect(() => mongodConf(config)).toThrow(/vaultServerName/);

        config.encryption.vaultServerName = "127.0.0.1";
        config.encryption.vaultTokenFile = "/etc/vault-token";
        config.encryption.vaultSecret = "secret/data/mongodb";
        expect(encryptionBlock(config)).toEqual({
            enableEncryption: true,
            vault: { serverName: "127.0.0.1", port: 8200, tokenFile: "/etc/vault-token", secret: "secret/data/mongodb" },
        });
        expect(mongodConf(config)).toContain("  vault:");
    });
});
