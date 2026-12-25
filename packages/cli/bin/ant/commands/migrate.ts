// `anteros migrate` — apply the pending data migrations.
//
// The work happens in the **project's own process** (`bun index.ts --migrate`),
// so the CLI needs no database driver: the boot reads the flag, syncs the
// tenants, applies the migrations and exits before starting the server.

import { relative, resolve } from "node:path"
import type { Command } from "../types.ts"
import { error, info, step } from "../ui.ts"

/** The flag the boot reads for each action. */
const ACTION_FLAG: Record<string, string> = {
  migrate: "--migrate",
  "migrate:status": "--migrate-status",
  "migrate:rollback": "--migrate-rollback",
}

/** Build the command for a given action, or `null` when the entry file is missing. */
async function runMigrationAction(action: string, args: string[], opts: Record<string, any>) {
  const entry = opts.entry ?? args[0] ?? "index.ts"
  const entryPath = resolve(entry)

  if (!(await Bun.file(entryPath).exists())) {
    error(`Entry file not found: ${relative(process.cwd(), entryPath) || entry}`)
    info("Run this command from the project root, or pass --entry <file>.")
    process.exit(1)
  }

  const flags: string[] = [ACTION_FLAG[action]!]
  if (opts.dry) flags.push("--dry")
  if (opts.to) flags.push("--to", String(opts.to))
  if (opts.steps) flags.push("--steps", String(opts.steps))
  if (opts.tenant) flags.push("--tenant", String(opts.tenant))

  const cmd = ["bun", entryPath, ...flags]
  step(cmd.join(" "))

  const child = Bun.spawn(cmd, {
    cwd: process.cwd(),
    stdout: "inherit",
    stderr: "inherit",
    stdin: "inherit",
  })

  process.exit((await child.exited) ?? 0)
}

export const migrate: Command = async ({ args, opts }) =>
  runMigrationAction("migrate", args, opts as Record<string, any>)

export const migrateStatus: Command = async ({ args, opts }) =>
  runMigrationAction("migrate:status", args, opts as Record<string, any>)

export const migrateRollback: Command = async ({ args, opts }) =>
  runMigrationAction("migrate:rollback", args, opts as Record<string, any>)
