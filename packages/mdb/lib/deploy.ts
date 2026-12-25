import { dirname, join } from "node:path";
import { MdbError } from "./errors";
import { shellQuote } from "./mongodConf";
import type { MdbConfig } from "./config";
import type { PlanStep } from "./install";
import { generateKeyfileContent, keyfileState, writeKeyfile } from "./keyfile";

/**
 * `mdb deploy` — push this machine's JSON config to several servers over **ssh**
 * and run `mdb install` on each of them.
 *
 *   [deploy]
 *   hosts = ["root@mongo1.example.net:22", "mongo2.example.net", …]
 *   user = ""                 # default ssh user when a host has none
 *   port = 22                 # default ssh port when a host has none
 *   identityFile = ""         # ssh -i <key>
 *   remoteConfig = "/etc/mdb/config.json"
 *   remoteCommand = "mdb install"
 *   parallel = false
 *   bootstrap = true          # install bun + the mdb package on a host where mdb is missing
 *   package = "@anteros/mdb"  # the npm package installed by the bootstrap — or a local `.tgz` tarball
 *
 * One SSH key must already reach every host (ssh-agent or `identityFile`).
 * **Bootstrap** (on by default) prepares the host: when `mdb` is missing it
 * installs `bun` system-wide under /usr/local (the official script
 * `curl -fsSL https://bun.sh/install | bash` with `BUN_INSTALL=/usr/local`) and
 * then `bun add -g <deploy.package>` — so `sudo mdb install` finds both afterwards.
 * `deploy.package` is an npm spec (`@anteros/mdb`, or pinned `@anteros/mdb@0.0.1`)
 * or a **local `.tgz` tarball**: it is scp'd to the host first and installed with
 * `bun add -g /tmp/mdb-package.tgz` — the path to use when the package is not
 * published on npm yet (build it with `bun pm pack`).
 * With `bootstrap = false` the host must already have `mdb` on its PATH.
 *
 * For a replica set, the **keyfile** is generated once here and pushed to every
 * host at the same path (`replicaSet.keyFile`) — the members must share it.
 */

export type DeployHost = {
    /** The entry as written in the config. */
    input: string;
    user: string;
    host: string;
    port: number;
    /** `user@host` — the ssh target. */
    target: string;
};

const HOST_PART = /^(?:([A-Za-z0-9._-]+)@)?(\[[0-9a-fA-F:]+\]|[A-Za-z0-9][A-Za-z0-9._-]*)(?::(\d{1,5}))?$/;

/** `[user@]host[:port]` → `{ user, host, port, target }`, defaults filled in. */
export function parseDeployHost(raw: string, defaults: { user?: string; port?: number } = {}): DeployHost {
    const input = String(raw ?? "").trim();
    const match = HOST_PART.exec(input);
    if (!match) {
        throw new MdbError(
            `Invalid deploy host '${raw}' — expected [user@]host[:port] (e.g. root@mongo1.example.net:22)`,
            "DEPLOY_HOST_INVALID",
        );
    }
    const user = match[1] || defaults.user || "";
    const host = match[2]!;
    const port = match[3] ? Number(match[3]) : (defaults.port ?? 22);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
        throw new MdbError(`Invalid ssh port for '${raw}' — 1..65535`, "DEPLOY_HOST_INVALID");
    }
    return { input, user, host, port, target: user ? `${user}@${host}` : host };
}

/** The hosts of `[deploy] hosts`, with `deploy.user` / `deploy.port` as defaults. */
export function deployHosts(config: MdbConfig, filter?: string[]): DeployHost[] {
    const all = config.deploy.hosts.map((entry) => parseDeployHost(entry, { user: config.deploy.user, port: config.deploy.port }));
    if (!all.length) {
        throw new MdbError(
            "No deploy host — set [deploy] hosts (mdb config set deploy.hosts \"root@mongo1.example.net,root@mongo2.example.net\")",
            "DEPLOY_NO_HOSTS",
        );
    }
    if (!filter?.length) return all;
    const wanted = new Set(filter.map((h) => h.trim().toLowerCase()));
    const picked = all.filter((h) => wanted.has(h.input.toLowerCase()) || wanted.has(h.host.toLowerCase()) || wanted.has(h.target.toLowerCase()));
    const missing = filter.filter((w) => !all.some((h) => w === h.input || w === h.host || w === h.target));
    if (missing.length) {
        throw new MdbError(`Unknown deploy host: ${missing.join(", ")} — configured: ${all.map((h) => h.input).join(", ")}`, "DEPLOY_HOST_UNKNOWN");
    }
    return picked;
}

/** The ssh options shared by every command — `-p`, optional `-i`, and `-o BatchMode=yes` for non-interactive runs. */
function sshOptions(config: MdbConfig, host: DeployHost): string {
    const identity = config.deploy.identityFile ? ` -i ${shellQuote(config.deploy.identityFile)}` : "";
    return `-p ${host.port}${identity}`;
}

/** `ssh -p 22 [-i key] user@host '<remote>'` — the remote command runs in its own shell. */
export function sshCommand(config: MdbConfig, host: DeployHost, remote: string): string {
    return `ssh ${sshOptions(config, host)} ${host.target} ${shellQuote(remote)}`;
}

/** `scp -P 22 [-i key] <local> user@host:<remote>`. */
export function scpCommand(config: MdbConfig, host: DeployHost, local: string, remote: string): string {
    const identity = config.deploy.identityFile ? ` -i ${shellQuote(config.deploy.identityFile)}` : "";
    return `scp -P ${host.port}${identity} ${shellQuote(local)} ${host.target}:${shellQuote(remote)}`;
}

/** Where the bootstrap installs bun on the host — included in sudo's secure_path, so `sudo mdb` finds it. */
export const REMOTE_BUN_DIR = "/usr/local";

/** Where a local `deploy.package` tarball lands on the host before `bun add -g`. */
export const REMOTE_PACKAGE_TARBALL = "/tmp/mdb-package.tgz";

/** Is `deploy.package` a local `.tgz` tarball (scp'd to the host) rather than an npm package spec? */
export function isPackageTarball(spec: string): boolean {
    return /\.tgz$/i.test(String(spec ?? "").trim());
}

/** What `bun add -g` receives on the host: the npm spec as-is, or the remote path of the tarball. */
export function remotePackageSource(config: MdbConfig): string {
    return isPackageTarball(config.deploy.package) ? REMOTE_PACKAGE_TARBALL : config.deploy.package;
}

/**
 * The remote script of the bootstrap step: a no-op when `mdb` is already on the
 * PATH, otherwise install `bun` (official script, system-wide under /usr/local)
 * then the mdb package globally (`bun add -g <source>` — an npm spec, or the
 * remote path of the tarball scp'd just before).
 *
 * One ssh call, idempotent: an existing bun is reused, curl + unzip are installed
 * through apt only when missing, and nothing is done when `command -v mdb` hits.
 */
export function bootstrapScript(packageSpec: string): string {
    return [
        "command -v mdb >/dev/null 2>&1 && exit 0",
        'bun=$(command -v bun 2>/dev/null || true)',
        `[ -n "$bun" ] || [ ! -x ${REMOTE_BUN_DIR}/bin/bun ] || bun=${REMOTE_BUN_DIR}/bin/bun`,
        'if [ -z "$bun" ]; then',
        "  if ! command -v curl >/dev/null 2>&1 || ! command -v unzip >/dev/null 2>&1; then",
        "    sudo apt-get update -qq && sudo DEBIAN_FRONTEND=noninteractive apt-get install -y -qq curl unzip",
        "  fi",
        `  curl -fsSL https://bun.sh/install | sudo env BUN_INSTALL=${REMOTE_BUN_DIR} bash`,
        `  bun=${REMOTE_BUN_DIR}/bin/bun`,
        "fi",
        `sudo env BUN_INSTALL=${REMOTE_BUN_DIR} "$bun" add -g ${packageSpec}`,
    ].join("\n");
}

/** `ssh … 'command -v mdb … || curl … bun add -g @anteros/mdb'` — the bootstrap of one host. */
export function bootstrapCommand(config: MdbConfig, host: DeployHost): string {
    return sshCommand(config, host, bootstrapScript(remotePackageSource(config)));
}

/** `scp <local.tgz> host:/tmp/mdb-package.tgz` — only when `deploy.package` is a local tarball. */
export function packageUploadCommand(config: MdbConfig, host: DeployHost): string {
    return scpCommand(config, host, config.deploy.package.trim(), REMOTE_PACKAGE_TARBALL);
}

/** The local keyfile that gets pushed to every host when a replica set is deployed. */
export function deployKeyfilePath(config: MdbConfig, stateDir?: string): string {
    if (config.deploy.keyFile) return config.deploy.keyFile;
    const base = stateDir ?? join(process.env.XDG_STATE_HOME ?? join(process.env.HOME ?? "~", ".local", "state"), "mdb");
    return join(base, "keyfile");
}

export type DeployHostPlan = { host: DeployHost; steps: PlanStep[] };
export type DeployPlan = { shared: PlanStep[]; hosts: DeployHostPlan[] };

/**
 * The deploy plan: one local keyfile step (replica set only), then per host
 * the config upload, the keyfile push (replica set), the remote install.
 * Pure data so `--dry-run` and the tests never touch ssh.
 */
export function deployPlan(
    config: MdbConfig,
    options: { configPath: string; hosts?: DeployHost[]; keyfile?: string; bootstrap?: boolean },
): DeployPlan {
    const hosts = options.hosts ?? deployHosts(config);
    const remoteConfig = config.deploy.remoteConfig;
    const tempConfig = "/tmp/mdb-config.json";
    const remoteCommand = config.deploy.remoteCommand.trim() || "mdb install";
    const replicaSet = Boolean(config.replicaSet.name);
    const keyfile = options.keyfile ?? deployKeyfilePath(config);
    const tempKeyfile = "/tmp/mdb-keyfile";

    const shared: PlanStep[] = [];
    if (replicaSet) {
        shared.push({
            id: "deploy-keyfile",
            title: `Ensure the shared keyfile exists locally (${keyfile})`,
            command: `mdb keyfile generate --path ${shellQuote(keyfile)}`,
        });
    }

    const bootstrap = options.bootstrap ?? config.deploy.bootstrap;
    const perHost: DeployHostPlan[] = hosts.map((host) => {
        const steps: PlanStep[] = [];

        if (bootstrap) {
            if (isPackageTarball(config.deploy.package)) {
                steps.push({
                    id: "deploy-package",
                    title: `[${host.target}] upload the package tarball (${config.deploy.package}) → ${REMOTE_PACKAGE_TARBALL}`,
                    command: packageUploadCommand(config, host),
                });
            }
            steps.push({
                id: "deploy-bootstrap",
                title: `[${host.target}] ensure bun + ${remotePackageSource(config)} (skipped when mdb is already there)`,
                command: bootstrapCommand(config, host),
            });
        }

        steps.push({
            id: "deploy-config",
            title: `[${host.target}] upload the config → ${remoteConfig}`,
            command:
                `${scpCommand(config, host, options.configPath, tempConfig)} && ` +
                sshCommand(
                    config,
                    host,
                    `sudo install -d -m 755 ${dirname(remoteConfig)} && ` +
                        `sudo install -m 644 ${tempConfig} ${remoteConfig} && rm -f ${tempConfig}`,
                ),
        });

        if (replicaSet) {
            const remoteKeyfile = config.replicaSet.keyFile;
            steps.push({
                id: "deploy-keyfile-push",
                title: `[${host.target}] push the keyfile → ${remoteKeyfile}`,
                command:
                    `${scpCommand(config, host, keyfile, tempKeyfile)} && ` +
                    sshCommand(
                        config,
                        host,
                        `sudo install -d -o mongodb -g mongodb -m 700 ${dirname(remoteKeyfile)} && ` +
                            `sudo install -o mongodb -g mongodb -m 400 ${tempKeyfile} ${remoteKeyfile} && rm -f ${tempKeyfile}`,
                    ),
            });
        }

        steps.push({
            id: "deploy-install",
            title: `[${host.target}] ${remoteCommand} --config ${remoteConfig}`,
            command: sshCommand(config, host, `sudo ${remoteCommand} --config ${remoteConfig}`),
        });

        return { host, steps };
    });

    return { shared, hosts: perHost };
}

/** Flatten a plan for the `--dry-run` printer. */
export function flattenDeployPlan(plan: DeployPlan): PlanStep[] {
    return [...plan.shared, ...plan.hosts.flatMap((h) => h.steps)];
}

export type DeployHostResult = { host: DeployHost; ok: boolean; error?: string };

/** Run one shell command (inherits stdio) and return its exit code. */
async function runSshCommand(command: string): Promise<number> {
    const child = Bun.spawn(["bash", "-c", command], { stdout: "inherit", stderr: "inherit", stdin: "inherit" });
    return await child.exited;
}

/**
 * Run the deploy: the shared step first (keyfile), then every host. Sequential
 * by default; `config.deploy.parallel` (or `options.parallel`) runs the hosts
 * concurrently. A failed host does not stop the others — the result says which
 * ones succeeded.
 */
export async function runDeploy(
    config: MdbConfig,
    options: {
        configPath: string;
        hosts?: DeployHost[];
        keyfile?: string;
        parallel?: boolean;
        bootstrap?: boolean;
        run?: (command: string) => Promise<number>;
    },
): Promise<{ ok: boolean; results: DeployHostResult[] }> {
    const run = options.run ?? runSshCommand;
    const hosts = options.hosts ?? deployHosts(config);
    const plan = deployPlan(config, {
        configPath: options.configPath,
        hosts,
        keyfile: options.keyfile,
        bootstrap: options.bootstrap,
    });

    // local keyfile: generate it once (crypto content) — re-generating would break the members sharing it
    if (config.replicaSet.name) {
        const path = options.keyfile ?? deployKeyfilePath(config);
        const state = await keyfileState(path);
        if (!state.exists && options.run === undefined) {
            await writeKeyfile(path, { content: generateKeyfileContent() });
        }
    }

    const runHost = async (entry: DeployHostPlan): Promise<DeployHostResult> => {
        for (const step of entry.steps) {
            const code = await run(step.command);
            if (code !== 0) return { host: entry.host, ok: false, error: `step '${step.id}' failed (exit ${code})` };
        }
        return { host: entry.host, ok: true };
    };

    const results: DeployHostResult[] = [];
    if (options.parallel ?? config.deploy.parallel) {
        results.push(...(await Promise.all(plan.hosts.map(runHost))));
    } else {
        for (const entry of plan.hosts) results.push(await runHost(entry));
    }

    return { ok: results.every((r) => r.ok), results };
}
