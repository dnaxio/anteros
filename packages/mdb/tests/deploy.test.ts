import { afterAll, describe, it, expect } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultConfig, formatConfig, parseConfig, setConfigValue } from "../lib/config";
import { MdbError } from "../lib/errors";
import { createProgram } from "../lib/cli";
import {
    bootstrapScript,
    deployHosts,
    deployKeyfilePath,
    deployPlan,
    flattenDeployPlan,
    isPackageTarball,
    packageUploadCommand,
    parseDeployHost,
    runDeploy,
    scpCommand,
    sshCommand,
} from "../lib/deploy";

const tmp = await mkdtemp(join(tmpdir(), "mdb-deploy-"));
afterAll(async () => {
    await rm(tmp, { recursive: true, force: true });
});

function withHosts() {
    const config = defaultConfig();
    config.deploy.hosts = ["root@mongo1.example.net:22", "root@mongo2.example.net", "mongo3.example.net"];
    config.deploy.user = "root";
    return config;
}

describe("deploy — host parsing", () => {
    it("parses [user@]host[:port] and fills the defaults", () => {
        expect(parseDeployHost("root@mongo1.example.net:2222")).toEqual({
            input: "root@mongo1.example.net:2222",
            user: "root",
            host: "mongo1.example.net",
            port: 2222,
            target: "root@mongo1.example.net",
        });
        expect(parseDeployHost("mongo2.example.net", { user: "deploy", port: 2200 })).toEqual({
            input: "mongo2.example.net",
            user: "deploy",
            host: "mongo2.example.net",
            port: 2200,
            target: "deploy@mongo2.example.net",
        });
        expect(parseDeployHost("[2001:db8::1]:22").host).toBe("[2001:db8::1]");
        expect(parseDeployHost("mongo1").port).toBe(22);
    });

    it("refuses a bad host entry", () => {
        for (const bad of ["", "root@", "mongo1:0", "mongo1:99999", "mongo1; rm -rf /", "-oProxyCommand=x", "a b"]) {
            expect(() => parseDeployHost(bad)).toThrow(MdbError);
        }
    });

    it("deployHosts applies the config defaults and refuses an empty list", () => {
        const hosts = deployHosts(withHosts());
        expect(hosts.map((h) => `${h.target}:${h.port}`)).toEqual([
            "root@mongo1.example.net:22",
            "root@mongo2.example.net:22",
            "root@mongo3.example.net:22",
        ]);
        expect(() => deployHosts(defaultConfig())).toThrow(/No deploy host/);
    });

    it("--host filters the list, unknown hosts are refused", () => {
        const config = withHosts();
        expect(deployHosts(config, ["mongo2.example.net"]).map((h) => h.host)).toEqual(["mongo2.example.net"]);
        expect(deployHosts(config, ["root@mongo1.example.net"]).map((h) => h.host)).toEqual(["mongo1.example.net"]);
        expect(() => deployHosts(config, ["nope.example.net"])).toThrow(/Unknown deploy host/);
    });
});

describe("deploy — ssh / scp commands", () => {
    it("ssh: port, identity, quoted remote command", () => {
        const config = withHosts();
        const host = deployHosts(config)[0]!;
        expect(sshCommand(config, host, "sudo mdb install --config /etc/mdb/config.toml")).toBe(
            "ssh -p 22 root@mongo1.example.net 'sudo mdb install --config /etc/mdb/config.toml'",
        );
        config.deploy.identityFile = "/root/.ssh/mongo_ed25519";
        expect(sshCommand(config, host, "id")).toBe("ssh -p 22 -i '/root/.ssh/mongo_ed25519' root@mongo1.example.net 'id'");
    });

    it("scp: -P uppercase for the port, quoted paths", () => {
        const config = withHosts();
        const host = deployHosts(config)[0]!;
        expect(scpCommand(config, host, "/tmp/mdb.json", "/tmp/mdb-config.json")).toBe(
            "scp -P 22 '/tmp/mdb.json' root@mongo1.example.net:'/tmp/mdb-config.json'",
        );
    });
});

describe("deploy — the plan", () => {
    it("standalone: config upload + remote install per host, nothing shared", () => {
        const config = withHosts();
        const plan = deployPlan(config, { configPath: "/tmp/local.json" });
        expect(plan.shared).toEqual([]);
        expect(plan.hosts).toHaveLength(3);

        const first = plan.hosts[0]!.steps;
        expect(first.map((s) => s.id)).toEqual(["deploy-bootstrap", "deploy-config", "deploy-install"]);

        // bootstrap first: bun + the mdb package, only when mdb is missing
        expect(first[0]!.command).toContain("command -v mdb >/dev/null 2>&1 && exit 0");
        expect(first[0]!.command).toContain("curl -fsSL https://bun.sh/install | sudo env BUN_INSTALL=/usr/local bash");
        expect(first[0]!.command).toContain('sudo env BUN_INSTALL=/usr/local "$bun" add -g @anteros/mdb');

        expect(first[1]!.command).toContain("scp -P 22 '/tmp/local.json' root@mongo1.example.net:'/tmp/mdb-config.json'");
        expect(first[1]!.command).toContain("sudo install -d -m 755 /etc/mdb");
        expect(first[1]!.command).toContain("sudo install -m 644 /tmp/mdb-config.json /etc/mdb/config.json");
        expect(first[2]!.command).toBe("ssh -p 22 root@mongo1.example.net 'sudo mdb install --config /etc/mdb/config.json'");
    });

    it("bootstrap = false drops the bootstrap step (the host must already have mdb)", () => {
        const config = withHosts();
        config.deploy.bootstrap = false;
        const plan = deployPlan(config, { configPath: "/tmp/local.json" });
        expect(plan.hosts[0]!.steps.map((s) => s.id)).toEqual(["deploy-config", "deploy-install"]);

        // the option overrides the config
        config.deploy.bootstrap = true;
        const withoutBootstrap = deployPlan(config, { configPath: "/tmp/local.json", bootstrap: false });
        expect(withoutBootstrap.hosts[0]!.steps.map((s) => s.id)).toEqual(["deploy-config", "deploy-install"]);
    });

    it("bootstrap installs the configured package — `@anteros/mdb@0.0.1` — in one ssh call", () => {
        const config = withHosts();
        config.deploy.package = "@anteros/mdb@0.0.1";
        const step = deployPlan(config, { configPath: "/tmp/local.json" }).hosts[0]!.steps[0]!;
        expect(step.id).toBe("deploy-bootstrap");
        expect(step.title).toContain("@anteros/mdb@0.0.1");
        expect(step.command.startsWith("ssh -p 22 root@mongo1.example.net '")).toBe(true);
        expect(step.command).toContain('"$bun" add -g @anteros/mdb@0.0.1');
        expect(step.command).toContain("apt-get install -y -qq curl unzip");
        // curl + unzip only when missing, bun reused when already there
        expect(step.command).toContain("if ! command -v curl >/dev/null 2>&1 || ! command -v unzip >/dev/null 2>&1; then");
        expect(step.command).toContain('bun=$(command -v bun 2>/dev/null || true)');
    });

    it("replica set: the shared keyfile step + a keyfile push per host", () => {
        const config = withHosts();
        config.replicaSet.name = "rs0";
        config.replicaSet.keyFile = "/etc/mongodb/keyfile";
        const plan = deployPlan(config, { configPath: "/tmp/local.json" });

        expect(plan.shared.map((s) => s.id)).toEqual(["deploy-keyfile"]);
        expect(plan.shared[0]!.command).toBe(`mdb keyfile generate --path '${deployKeyfilePath(config)}'`);

        const steps = plan.hosts[0]!.steps;
        expect(steps.map((s) => s.id)).toEqual(["deploy-bootstrap", "deploy-config", "deploy-keyfile-push", "deploy-install"]);
        expect(steps[2]!.command).toContain("scp -P 22");
        expect(steps[2]!.command).toContain("sudo install -d -o mongodb -g mongodb -m 700 /etc/mongodb");
        expect(steps[2]!.command).toContain("sudo install -o mongodb -g mongodb -m 400 /tmp/mdb-keyfile /etc/mongodb/keyfile");
    });

    it("a custom remote config path, command and keyfile are honoured", () => {
        const config = withHosts();
        config.replicaSet.name = "rs0";
        config.replicaSet.keyFile = "/etc/mongodb/keyfile";
        config.deploy.remoteConfig = "/opt/mdb/config.toml";
        config.deploy.remoteCommand = "bunx @anteros/mdb install";
        config.deploy.keyFile = "/srv/keys/rs0.key";
        const plan = deployPlan(config, { configPath: "/tmp/local.json" });
        expect(plan.shared[0]!.command).toContain("/srv/keys/rs0.key");
        expect(plan.hosts[0]!.steps[1]!.command).toContain("/opt/mdb");
        expect(plan.hosts[0]!.steps[1]!.command).toContain("/opt/mdb/config.toml");
        expect(plan.hosts[0]!.steps[3]!.command).toContain("sudo bunx @anteros/mdb install --config");
    });

    it("flattenDeployPlan puts the shared step first", () => {
        const config = withHosts();
        config.replicaSet.name = "rs0";
        config.replicaSet.keyFile = "/etc/mongodb/keyfile";
        const flat = flattenDeployPlan(deployPlan(config, { configPath: "/tmp/local.json" }));
        expect(flat[0]!.id).toBe("deploy-keyfile");
        expect(flat.filter((s) => s.id === "deploy-install")).toHaveLength(3);
    });
});

describe("deploy — local package tarball (package not on npm yet)", () => {
    it("isPackageTarball spots a .tgz, not an npm spec", () => {
        expect(isPackageTarball("/tmp/anteros-mdb-0.0.1.tgz")).toBe(true);
        expect(isPackageTarball("./anteros-mdb-0.0.1.TGZ")).toBe(true);
        expect(isPackageTarball("@anteros/mdb")).toBe(false);
        expect(isPackageTarball("@anteros/mdb@0.0.1")).toBe(false);
    });

    it("a .tgz package adds a scp step, then the bootstrap runs bun add -g on the remote path", () => {
        const config = withHosts();
        config.deploy.package = "/srv/build/anteros-mdb-0.0.1.tgz";
        const steps = deployPlan(config, { configPath: "/tmp/local.json" }).hosts[0]!.steps;

        expect(steps.map((s) => s.id)).toEqual(["deploy-package", "deploy-bootstrap", "deploy-config", "deploy-install"]);

        expect(steps[0]!.command).toBe(
            "scp -P 22 '/srv/build/anteros-mdb-0.0.1.tgz' root@mongo1.example.net:'/tmp/mdb-package.tgz'",
        );
        expect(steps[0]!.title).toContain("/srv/build/anteros-mdb-0.0.1.tgz");
        expect(steps[1]!.command).toContain("curl -fsSL https://bun.sh/install | sudo env BUN_INSTALL=/usr/local bash");
        expect(steps[1]!.command).toContain('sudo env BUN_INSTALL=/usr/local "$bun" add -g /tmp/mdb-package.tgz');
        // no npm fetch in that script — the package comes from the tarball
        expect(steps[1]!.command).not.toContain("add -g @anteros/mdb");
        expect(steps[1]!.title).toContain("/tmp/mdb-package.tgz");
    });

    it("bootstrap = false, a tarball package adds no step at all", () => {
        const config = withHosts();
        config.deploy.package = "./anteros-mdb-0.0.1.tgz";
        const steps = deployPlan(config, { configPath: "/tmp/local.json", bootstrap: false }).hosts[0]!.steps;
        expect(steps.map((s) => s.id)).toEqual(["deploy-config", "deploy-install"]);
    });

    it("packageUploadCommand scp's the tarball to /tmp/mdb-package.tgz", () => {
        const config = withHosts();
        config.deploy.package = "/tmp/anteros-mdb-0.0.1.tgz";
        const host = deployHosts(config)[0]!;
        expect(packageUploadCommand(config, host)).toBe(
            "scp -P 22 '/tmp/anteros-mdb-0.0.1.tgz' root@mongo1.example.net:'/tmp/mdb-package.tgz'",
        );
    });

    it("validates: a .tgz path is accepted, a bad path or bad npm name is refused", () => {
        const config = defaultConfig();
        setConfigValue(config, "deploy.package", "/tmp/anteros-mdb-0.0.1.tgz");
        expect(config.deploy.package).toBe("/tmp/anteros-mdb-0.0.1.tgz");
        setConfigValue(config, "deploy.package", "./anteros-mdb-0.0.1.tgz");
        expect(config.deploy.package).toBe("./anteros-mdb-0.0.1.tgz");
        expect(() => setConfigValue(config, "deploy.package", "../evil/x.tgz")).toThrow(/CONFIG_INVALID|npm package name|tgz path/);
        expect(() => setConfigValue(config, "deploy.package", "/tmp/a b.tgz")).toThrow(MdbError);
        expect(() => setConfigValue(config, "deploy.package", "/tmp/x;rm -rf /.tgz")).toThrow(MdbError);
        setConfigValue(config, "deploy.package", "@anteros/mdb@0.0.1");
        expect(config.deploy.package).toBe("@anteros/mdb@0.0.1");
        // round-trip
        expect(parseConfig(formatConfig(config)).deploy.package).toBe("@anteros/mdb@0.0.1");
    });

    it("the bootstrap script quotes nothing it cannot: it stays valid shell with the tarball path", () => {
        const script = bootstrapScript("/tmp/mdb-package.tgz");
        expect(script.split("\n").at(-1)).toBe('sudo env BUN_INSTALL=/usr/local "$bun" add -g /tmp/mdb-package.tgz');
        expect(script).toContain("command -v mdb >/dev/null 2>&1 && exit 0");
    });
});

describe("deploy — execution", () => {
    it("runs every host in order and reports each result", async () => {
        const config = withHosts();
        config.deploy.hosts = ["root@a.example.net", "root@b.example.net"];
        const calls: string[] = [];
        const result = await runDeploy(config, {
            configPath: "/tmp/local.json",
            run: async (command) => {
                calls.push(command);
                return 0;
            },
        });
        expect(result.ok).toBe(true);
        expect(result.results.map((r) => r.host.target)).toEqual(["root@a.example.net", "root@b.example.net"]);
        expect(calls).toHaveLength(6);
        expect(calls[0]).toContain("root@a.example.net");
        expect(calls[0]).toContain("add -g @anteros/mdb");
        expect(calls[3]).toContain("root@b.example.net");
    });

    it("a failing host stops at its failed step but the others still run", async () => {
        const config = withHosts();
        config.deploy.hosts = ["root@a.example.net", "root@b.example.net"];
        const result = await runDeploy(config, {
            configPath: "/tmp/local.json",
            bootstrap: false,
            run: async (command) => (command.includes("root@a.example.net") ? 1 : 0),
        });
        expect(result.ok).toBe(false);
        expect(result.results[0]).toMatchObject({ ok: false, error: "step 'deploy-config' failed (exit 1)" });
        expect(result.results[1]).toMatchObject({ ok: true });
    });

    it("parallel runs the hosts concurrently", async () => {
        const config = withHosts();
        config.deploy.hosts = ["root@a.example.net", "root@b.example.net"];
        config.deploy.parallel = true;
        let active = 0;
        let peak = 0;
        const result = await runDeploy(config, {
            configPath: "/tmp/local.json",
            run: async () => {
                active++;
                peak = Math.max(peak, active);
                await new Promise((r) => setTimeout(r, 10));
                active--;
                return 0;
            },
        });
        expect(result.ok).toBe(true);
        expect(peak).toBeGreaterThan(1);
    });
});

describe("deploy — config section", () => {
    it("defaults", () => {
        expect(defaultConfig().deploy).toEqual({
            hosts: [],
            user: "",
            port: 22,
            identityFile: "",
            keyFile: "",
            remoteConfig: "/etc/mdb/config.json",
            remoteCommand: "mdb install",
            parallel: false,
            bootstrap: true,
            package: "@anteros/mdb",
        });
    });

    it("validates hosts / user / port and round-trips through JSON", () => {
        const config = defaultConfig();
        setConfigValue(config, "deploy.hosts", "root@mongo1.example.net:22, mongo2.example.net");
        expect(config.deploy.hosts).toEqual(["root@mongo1.example.net:22", "mongo2.example.net"]);
        setConfigValue(config, "deploy.hosts", ["deploy@mongo3.example.net:2200"]);
        expect(config.deploy.hosts).toEqual(["deploy@mongo3.example.net:2200"]);
        setConfigValue(config, "deploy.user", "deploy");
        expect(config.deploy.user).toBe("deploy");

        expect(() => setConfigValue(config, "deploy.hosts", "mongo1; rm -rf /")).toThrow(/\[user@\]host\[:port\]/);
        expect(() => setConfigValue(config, "deploy.hosts", "-oProxyCommand=x")).toThrow(MdbError);
        expect(() => setConfigValue(config, "deploy.user", "root; id")).toThrow(/ssh user/);
        expect(() => setConfigValue(config, "deploy.port", "70000")).toThrow(/1 and 65535/);
        setConfigValue(config, "deploy.package", "@anteros/mdb@0.0.1");
        expect(config.deploy.package).toBe("@anteros/mdb@0.0.1");
        expect(() => setConfigValue(config, "deploy.package", "mdb; rm -rf /")).toThrow(/npm package name/);
        expect(() => setConfigValue(config, "deploy.package", "-g evil")).toThrow(/npm package name/);
        setConfigValue(config, "deploy.package", "@anteros/mdb");
        setConfigValue(config, "deploy.bootstrap", "false");
        expect(config.deploy.bootstrap).toBe(false);

        const text = formatConfig(config);
        expect(JSON.parse(text).deploy.hosts).toEqual(["deploy@mongo3.example.net:2200"]);
        expect(parseConfig(text).deploy).toEqual(config.deploy);
    });
});

describe("deploy — CLI", () => {
    it("declares deploy with --host, --parallel, --dry-run and --yes", () => {
        const program = createProgram("0.0.1");
        const deploy = program.commands.find((c) => c.name() === "deploy")!;
        expect(deploy).toBeDefined();
        const flags = deploy.options.map((o) => o.long);
        expect(flags).toEqual(expect.arrayContaining(["--config", "--host", "--parallel", "--no-bootstrap", "--dry-run", "--yes"]));
    });
});
