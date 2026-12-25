#!/usr/bin/env bun
/**
 * `mdb` — install and manage MongoDB Community Edition 8.x on Debian and
 * Ubuntu Linux servers.
 *
 * The command tree lives in `lib/cli.ts` (commander); this entry only loads the
 * package version, parses the arguments and turns a `MdbError` into one line.
 */

import { createProgram } from "../lib/cli";
import { MdbError } from "../lib/errors";

const manifest = (await Bun.file(new URL("../package.json", import.meta.url)).json()) as { version?: string };

try {
    await createProgram(manifest.version ?? "0.0.0").parseAsync(process.argv);
} catch (err) {
    if (err instanceof MdbError) {
        console.error(`mdb: ${err.message}`);
        process.exit(1);
    }
    throw err;
}
