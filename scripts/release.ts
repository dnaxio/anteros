/**
 * Release — publish the `@anteros/*` packages, in dependency order.
 *
 *   bun run release            # publish what is not on npm yet
 *   bun run release --dry-run  # show what would be published, publish nothing
 *
 * A package whose **exact version** is already on the registry is skipped, so the
 * script is idempotent: a re-run after a partial publish finishes the job.
 *
 * `bun publish` rewrites `workspace:*` to the real version at pack time
 * (`@anteros/core` → `@anteros/duckdb: "0.0.15"`), which is why it is used here
 * rather than `npm publish`. Auth comes from `.npmrc` / `NODE_AUTH_TOKEN`.
 */

import { readdir } from "node:fs/promises";
import path from "node:path";

const ROOT = path.resolve(import.meta.dir, "..");
const PACKAGES_DIR = path.join(ROOT, "packages");
const REGISTRY = "https://registry.npmjs.org";

/** Publish order: a package is published after the workspace packages it depends on. */
const ORDER = ["duckdb", "core", "sdk", "cli", "gateway", "reco"];

type Pkg = { dir: string; name: string; version: string };

async function readPackages(): Promise<Pkg[]> {
    const dirs = await readdir(PACKAGES_DIR, { withFileTypes: true });
    const known = new Set(dirs.filter((d) => d.isDirectory()).map((d) => d.name));
    const ordered = [
        ...ORDER.filter((name) => known.has(name)),
        ...[...known].filter((name) => !ORDER.includes(name)).sort(),
    ];

    const out: Pkg[] = [];
    for (const dir of ordered) {
        const file = path.join(PACKAGES_DIR, dir, "package.json");
        const json = (await Bun.file(file).json()) as { name?: string; version?: string; private?: boolean };
        if (!json.name || !json.version || json.private) continue;
        out.push({ dir: path.join(PACKAGES_DIR, dir), name: json.name, version: json.version });
    }
    return out;
}

/** Is this exact version already on the registry? */
async function isPublished(name: string, version: string): Promise<boolean> {
    const url = `${REGISTRY}/${encodeURIComponent(name)}/${encodeURIComponent(version)}`;
    try {
        const res = await fetch(url, {
            headers: { accept: "application/json" },
            signal: AbortSignal.timeout(5_000),
        });
        if (res.status === 200) return true;
        if (res.status === 404) return false;
        // any other answer (rate limit, registry hiccup…) → let `bun publish` decide
        return false;
    } catch {
        return false;
    }
}

async function publish(pkg: Pkg, dryRun: boolean): Promise<number> {
    const args = ["bun", "publish", "--access", "public"];
    if (dryRun) args.push("--dry-run");
    console.log(`\n▶ ${pkg.name}@${pkg.version}`);
    const child = Bun.spawn(args, { cwd: pkg.dir, stdout: "inherit", stderr: "inherit" });
    return await child.exited;
}

async function main() {
    const dryRun = process.argv.includes("--dry-run");
    const packages = await readPackages();

    let published = 0;
    let skipped = 0;
    const failed: string[] = [];

    for (const pkg of packages) {
        if (await isPublished(pkg.name, pkg.version)) {
            console.log(`• ${pkg.name}@${pkg.version} — already on npm, skipped`);
            skipped++;
            continue;
        }
        const code = await publish(pkg, dryRun);
        if (code === 0) {
            published++;
        } else {
            failed.push(`${pkg.name}@${pkg.version}`);
            console.error(`✗ ${pkg.name}@${pkg.version} — publish failed (exit ${code})`);
            // Do not publish a dependent after its dependency failed.
            break;
        }
    }

    console.log(
        `\n${dryRun ? "dry-run — " : ""}${published} package(s) ${dryRun ? "would be published" : "published"}, ${skipped} skipped` +
            (failed.length ? `, failed: ${failed.join(", ")}` : ""),
    );
    if (failed.length) process.exit(1);
}

await main();
