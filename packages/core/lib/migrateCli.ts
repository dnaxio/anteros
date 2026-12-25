import { logger } from "../utils/logger";
import { migrations } from "./migrations";

/**
 * The migrations CLI side — what `anteros migrate` (and `migrate:status`,
 * `migrate:rollback`) runs inside the project process.
 *
 * `anteros migrate` starts `bun index.ts --migrate`: the flags below are read
 * by the boot, which then applies the migrations and exits **before** the API
 * starts. No server, no socket, no replication — just the tenant databases.
 *
 *   --migrate                 apply the pending migrations
 *   --migrate-status          list every migration: applied / pending
 *   --migrate-rollback        undo the last applied migration
 *   --dry                     plan only (apply / rollback)
 *   --to <name>               stop after this migration
 *   --steps <n>               rollback: how many migrations to undo (default 1)
 *   --tenant <id[,id]>        restrict to one or several tenants
 */

export type MigrateCliAction = "run" | "status" | "rollback";

export type MigrateCliRequest = {
    action: MigrateCliAction;
    dryRun: boolean;
    to?: string;
    steps?: number;
    tenants?: string[];
};

/** Read a flag's value (`--to x`, `--to=x`, `--to` then a bare arg). */
function flagValue(argv: string[], name: string): string | undefined {
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i]!;
        if (arg === name) {
            const next = argv[i + 1];
            return next && !next.startsWith("-") ? next : undefined;
        }
        if (arg.startsWith(`${name}=`)) return arg.slice(name.length + 1) || undefined;
    }
    return undefined;
}

/** Every occurrence of a flag (`--tenant a --tenant b` or `--tenant a,b`). */
function flagValues(argv: string[], name: string): string[] {
    const out: string[] = [];
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i]!;
        if (arg === name) {
            const next = argv[i + 1];
            if (next && !next.startsWith("-")) out.push(next);
        } else if (arg.startsWith(`${name}=`)) {
            const value = arg.slice(name.length + 1);
            if (value) out.push(value);
        }
    }
    return out;
}

/** `null` when the command line asks for no migration work. */
export function parseMigrateRequest(argv: string[] = process.argv): MigrateCliRequest | null {
    const action: MigrateCliAction | null = argv.includes("--migrate-rollback")
        ? "rollback"
        : argv.includes("--migrate-status")
            ? "status"
            : argv.includes("--migrate")
                ? "run"
                : null;
    if (!action) return null;

    const tenants = flagValues(argv, "--tenant")
        .flatMap((value) => value.split(","))
        .map((id) => id.trim())
        .filter(Boolean);
    const stepsRaw = flagValue(argv, "--steps");
    const steps = stepsRaw !== undefined ? Number(stepsRaw) : undefined;

    return {
        action,
        dryRun: argv.includes("--dry"),
        ...(flagValue(argv, "--to") ? { to: flagValue(argv, "--to") } : {}),
        ...(Number.isFinite(steps) ? { steps } : {}),
        ...(tenants.length ? { tenants } : {}),
    };
}

function line(text: string) {
    console.log(text);
}

/** Execute the request and return the process exit code. */
export async function runMigrateCli(request: MigrateCliRequest): Promise<number> {
    const tenant = request.tenants?.length ? request.tenants : undefined;
    const label = `${request.action} — tenants: ${tenant ? tenant.join(", ") : "all"}`;
    logger.file("migrations: cli", { action: request.action, tenants: tenant ?? "all", dryRun: request.dryRun });

    try {
        if (request.action === "status") {
            const rows = await migrations.status({ tenant });
            let pending = 0;
            for (const { tenant: id, migrations: list } of rows) {
                line(id);
                if (!list.length) {
                    line("  (no migrations declared)");
                    continue;
                }
                for (const m of list) {
                    const mark = m.state === "applied" ? "✓" : "•";
                    const when = m.appliedAt ? `  ${m.appliedAt}` : "";
                    const ms = m.durationMs !== undefined ? `  ${m.durationMs} ms` : "";
                    const modified = m.modified ? "  (modified since)" : "";
                    const down = m.hasDown ? "" : "  (no down)";
                    line(`  ${mark} ${m.name}  ${m.state}${ms}${when}${modified}${down}`);
                    if (m.state === "pending") pending++;
                }
            }
            if (request.dryRun === false && pending > 0) line(`\n${pending} pending migration(s).`);
            return 0;
        }

        if (request.action === "rollback") {
            if (request.dryRun) {
                const rows = await migrations.status({ tenant });
                let shown = 0;
                for (const { tenant: id, migrations: list } of rows) {
                    const applied = list.filter((m) => m.state === "applied").sort((a, b) => b.name.localeCompare(a.name));
                    const take = applied.slice(0, request.steps ?? 1);
                    for (const m of take) {
                        line(`${id}  would revert ${m.name}${m.hasDown ? "" : "   (irreversible)"}`);
                        shown++;
                    }
                }
                if (!shown) line("nothing to roll back.");
                return 0;
            }
            const results = await migrations.rollback({ tenant, steps: request.steps });
            for (const r of results) {
                for (const rv of r.reverted) line(`${r.tenant}  ↶ ${rv.name}  (${rv.durationMs} ms)`);
                if (!r.reverted.length && !r.refused) line(`${r.tenant}  nothing to roll back`);
            }
            return 0;
        }

        const results = await migrations.run({ tenant, dryRun: request.dryRun, to: request.to });
        for (const r of results) {
            if (request.dryRun) {
                if (!r.plan.length) line(`${r.tenant}  nothing to apply`);
                for (const name of r.plan) line(`${r.tenant}  would apply ${name}`);
            } else if (!r.applied.length) {
                line(`${r.tenant}  nothing to apply${r.pending.length ? ` — ${r.pending.length} still pending` : ""}`);
            } else {
                for (const a of r.applied) line(`${r.tenant}  ✓ ${a.name}  (${a.durationMs} ms)`);
            }
        }
        return 0;
    } catch (err: any) {
        console.error(`✗ ${label}: ${err?.message ?? err}`);
        logger.file("error", "migrations: cli failed", { action: request.action, error: err?.message, code: err?.code });
        return 1;
    }
}
