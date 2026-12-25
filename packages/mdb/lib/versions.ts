import { MdbError } from "./errors";

/**
 * Which MongoDB build `mdb` installs, and the versions it accepts.
 *
 * **mdb controls the versions**: only the series in `SUPPORTED_SERIES` — 8.0
 * and 8.3 — are accepted, for both editions. There is no patch selection
 * (`8.0.12`) and no Debian revision (`8.0.40-17.bullseye`): the repository
 * serves the latest patch of the series, and the install resources of each
 * series live in `lib/resources.ts`.
 *
 * - `mongodb` — **MongoDB Community Edition** (official MongoDB APT repo, series 8.0 and 8.3)
 *   https://www.mongodb.com/docs/v8.0/tutorial/install-mongodb-on-debian/
 * - `percona` — **Percona Server for MongoDB** (Percona APT repo, `psmdb-80` / `psmdb-83`)
 *   https://docs.percona.com/percona-server-for-mongodb/8.3/install/apt.html
 */

export type MongoEdition = "mongodb" | "percona";

/** The only series mdb installs — MongoDB Community and Percona alike. */
export const SUPPORTED_SERIES = ["8.0", "8.3"] as const;
export type MongoSeries = (typeof SUPPORTED_SERIES)[number];

export const EDITIONS: Record<MongoEdition, { label: string; series: readonly MongoSeries[] }> = {
    mongodb: { label: "MongoDB Community Edition", series: SUPPORTED_SERIES },
    percona: { label: "Percona Server for MongoDB", series: SUPPORTED_SERIES },
};

/** `8.0` — the series installed when the config does not name one. */
export const MONGO_SERIES: MongoSeries = "8.0";

export type MongoVersion = {
    /** What the caller asked for, as typed. */
    input: string;
    /** The build this version belongs to. */
    edition: MongoEdition;
    /** `8` — the only accepted major. */
    major: 8;
    /** `8.0` or `8.3` — the series mdb installs (and the APT line uses). */
    series: MongoSeries;
    /** `8.0` or `8.3`. */
    label: string;
};

const EDITION_ALIASES: Record<string, MongoEdition> = {
    mongodb: "mongodb",
    mongo: "mongodb",
    community: "mongodb",
    "mongodb-community": "mongodb",
    percona: "percona",
    psmdb: "percona",
};

/** `"percona"`, `"mongodb"`, `"mongo"`… → the edition; anything else is refused. */
export function parseEdition(raw: string): MongoEdition {
    const value = String(raw ?? "").trim().toLowerCase();
    const edition = EDITION_ALIASES[value];
    if (!edition) {
        throw new MdbError(
            `Unknown MongoDB edition '${raw}' — expected mongodb or percona`,
            "EDITION_INVALID",
        );
    }
    return edition;
}

/**
 * Parse a MongoDB version: **only the series mdb ships** — `8.0` and `8.3`
 * (`8` is an alias of `8.0`), for either edition. A patch or a Debian revision
 * (`8.0.12`, `8.0.40-17.bullseye`) is refused: mdb pins the series, not the patch.
 */
export function parseMongoVersion(raw: string, edition: MongoEdition = "mongodb"): MongoVersion {
    const input = String(raw ?? "").trim();
    const cleaned = input.toLowerCase().replace(/^v/, "");
    const supported = SUPPORTED_SERIES.join(", ");

    if (cleaned === "8") {
        return { input, edition, major: 8, series: MONGO_SERIES, label: MONGO_SERIES };
    }

    const match = /^(\d+)(?:\.(\d+))?$/.exec(cleaned);
    if (!match) {
        throw new MdbError(
            `Invalid MongoDB version '${raw}' — supported versions: ${supported}` +
                (/(\.\d+)+$|-\w/.test(cleaned) ? " (a patch or a Debian revision is not selectable — mdb installs the series)" : ""),
            "VERSION_INVALID",
        );
    }

    const major = Number(match[1]);
    if (major !== 8) {
        throw new MdbError(
            `Unsupported MongoDB version '${raw}' — only ${supported} are supported (${EDITIONS[edition].label})`,
            "VERSION_UNSUPPORTED",
        );
    }

    const series = `${major}.${Number(match[2] ?? 0)}`;
    if (!(SUPPORTED_SERIES as readonly string[]).includes(series)) {
        throw new MdbError(
            `Unsupported MongoDB version '${raw}' for ${EDITIONS[edition].label} — supported versions: ${supported}`,
            "VERSION_UNSUPPORTED",
        );
    }

    return { input, edition, major: 8, series: series as MongoSeries, label: series };
}
