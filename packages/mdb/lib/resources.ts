import { MdbError } from "./errors";
import type { MongoEdition, MongoSeries } from "./versions";

/**
 * **The install resources** — what `mdb` knows about each version it ships.
 *
 * `mdb` controls the versions: only the series listed in `SUPPORTED_SERIES`
 * (8.0 and 8.3) are accepted, for both editions, and each one carries its own
 * resources — the APT repository and its signing key, the packages that make
 * the binaries, and the platforms the vendor actually publishes them for.
 *
 * Sources (checked against the vendors' repositories):
 * - https://www.mongodb.com/docs/v8.0/tutorial/install-mongodb-on-debian/
 * - https://repo.mongodb.org/apt/{debian,ubuntu}/dists/<codename>/mongodb-org/<series>/
 * - https://docs.percona.com/percona-server-for-mongodb/8.3/install/apt.html
 * - https://repo.percona.com/psmdb-80|psmdb-83/apt/dists/<codename>/
 */

/** Debian/Ubuntu architecture names the vendors publish binaries for. */
export type Arch = "amd64" | "arm64";
export type DistroFamily = "debian" | "ubuntu";

/** A platform (family + codenames + architectures) the vendor publishes the server package for. */
export type ResourceTarget = { family: DistroFamily; codenames: readonly string[]; arches: readonly Arch[] };

export type MongodbRepo = {
    kind: "mongodb";
    /** The signing key of the repositories (shared by every 8.x series — the `server-8.0.asc` key covers 8.3 too). */
    gpgKeyUrl: string;
    /** Where the key is stored — `/usr/share/keyrings/mongodb-server-8.0.gpg`. */
    keyring: string;
    /** `/etc/apt/sources.list.d/mongodb-org-<series>.list`. */
    listFile: string;
    baseUrl: Record<DistroFamily, string>;
    component: Record<DistroFamily, string>;
};

export type PerconaRepo = {
    kind: "percona";
    /** `percona-release_latest.<codename>_all.deb` — the repository helper. */
    releaseUrl: string;
    /** `psmdb-80` / `psmdb-83` — the `percona-release enable <repo> release` name. */
    repoName: string;
};

export type VersionResources = {
    edition: MongoEdition;
    series: MongoSeries;
    /** APT packages needed to add the repository (apt pulls the binaries' own libs — libssl3, libcurl4, tzdata…). */
    prerequisites: string[];
    repo: MongodbRepo | PerconaRepo;
    /**
     * The APT packages that make the binaries.
     * - `bundle` — the single metapackage that installs everything (`mongodb-org`, `percona-server-mongodb`)
     * - `core` — the server + mongos packages when the metapackage is not used
     * - `shell` — `mongosh` (its own package, not tied to the server series)
     * - `tools` — `mongodump` / `mongorestore` / …
     */
    packages: { bundle: string; core: string[]; shell: string[]; tools: string[] };
    /** The platforms the vendor publishes the server package for. */
    targets: ResourceTarget[];
};

const MONGODB_GPG_KEY = "https://pgp.mongodb.com/server-8.0.asc";
const MONGODB_KEYRING = "/usr/share/keyrings/mongodb-server-8.0.gpg";
const PERCONA_RELEASE_URL = "https://repo.percona.com/apt/percona-release_latest.$(lsb_release -sc)_all.deb";

function mongodbRepo(series: MongoSeries): MongodbRepo {
    return {
        kind: "mongodb",
        gpgKeyUrl: MONGODB_GPG_KEY,
        keyring: MONGODB_KEYRING,
        listFile: `/etc/apt/sources.list.d/mongodb-org-${series}.list`,
        baseUrl: {
            debian: "https://repo.mongodb.org/apt/debian",
            ubuntu: "https://repo.mongodb.org/apt/ubuntu",
        },
        component: { debian: "main", ubuntu: "multiverse" },
    };
}

function perconaRepoOf(series: MongoSeries): PerconaRepo {
    return { kind: "percona", releaseUrl: PERCONA_RELEASE_URL, repoName: `psmdb-${series.replace(".", "")}` };
}

/** MongoDB Community 8.x: Debian 12 (amd64) and Ubuntu 20.04/22.04/24.04 (amd64 + arm64). */
const MONGODB_TARGETS: ResourceTarget[] = [
    { family: "debian", codenames: ["bookworm"], arches: ["amd64"] },
    { family: "ubuntu", codenames: ["focal", "jammy", "noble"], arches: ["amd64", "arm64"] },
];

/** Percona Server for MongoDB 8.0: Debian 12/13 and Ubuntu 20.04/22.04/24.04, amd64 + arm64. */
const PERCONA_80_TARGETS: ResourceTarget[] = [
    { family: "debian", codenames: ["bookworm", "trixie"], arches: ["amd64", "arm64"] },
    { family: "ubuntu", codenames: ["focal", "jammy", "noble"], arches: ["amd64", "arm64"] },
];

/** Percona Server for MongoDB 8.3: Debian 12/13, Ubuntu 22.04/24.04 (no focal build), amd64 + arm64. */
const PERCONA_83_TARGETS: ResourceTarget[] = [
    { family: "debian", codenames: ["bookworm", "trixie"], arches: ["amd64", "arm64"] },
    { family: "ubuntu", codenames: ["jammy", "noble"], arches: ["amd64", "arm64"] },
];

/** The catalog — one entry per edition + series mdb installs. */
export const VERSION_RESOURCES: Record<string, VersionResources> = {
    "mongodb:8.0": {
        edition: "mongodb",
        series: "8.0",
        prerequisites: ["gnupg", "curl"],
        repo: mongodbRepo("8.0"),
        packages: {
            bundle: "mongodb-org",
            core: ["mongodb-org-database"],
            shell: ["mongodb-mongosh"],
            tools: ["mongodb-org-tools"],
        },
        targets: MONGODB_TARGETS,
    },
    "mongodb:8.3": {
        edition: "mongodb",
        series: "8.3",
        prerequisites: ["gnupg", "curl"],
        repo: mongodbRepo("8.3"),
        packages: {
            bundle: "mongodb-org",
            core: ["mongodb-org-database"],
            shell: ["mongodb-mongosh"],
            tools: ["mongodb-org-tools"],
        },
        targets: MONGODB_TARGETS,
    },
    "percona:8.0": {
        edition: "percona",
        series: "8.0",
        prerequisites: ["gnupg", "curl", "wget", "lsb-release"],
        repo: perconaRepoOf("8.0"),
        packages: {
            bundle: "percona-server-mongodb",
            core: ["percona-server-mongodb-server", "percona-server-mongodb-mongos"],
            shell: ["percona-server-mongodb-shell"],
            tools: ["percona-server-mongodb-tools"],
        },
        targets: PERCONA_80_TARGETS,
    },
    "percona:8.3": {
        edition: "percona",
        series: "8.3",
        prerequisites: ["gnupg", "curl", "wget", "lsb-release"],
        repo: perconaRepoOf("8.3"),
        packages: {
            bundle: "percona-server-mongodb",
            core: ["percona-server-mongodb-server", "percona-server-mongodb-mongos"],
            shell: ["percona-server-mongodb-shell"],
            tools: ["percona-server-mongodb-tools"],
        },
        targets: PERCONA_83_TARGETS,
    },
};

/** The resources for an edition + series (`VERSION_UNSUPPORTED` when mdb does not ship it). */
export function versionResources(edition: MongoEdition, series: string): VersionResources {
    const resources = VERSION_RESOURCES[`${edition}:${series}`];
    if (!resources) {
        throw new MdbError(
            `No install resources for ${edition} ${series} — mdb ships: ${Object.keys(VERSION_RESOURCES)
                .map((key) => key.replace(":", " "))
                .join(", ")}`,
            "VERSION_UNSUPPORTED",
        );
    }
    return resources;
}

export type TargetSupport = { ok: true } | { ok: false; code: "UNSUPPORTED_OS" | "UNSUPPORTED_ARCH"; message: string };

/**
 * Does the vendor publish this edition + series for this platform?
 * Checked against the vendors' repositories: MongoDB Community has no Debian
 * arm64 build and no Debian 13 one; Percona 8.3 has no Ubuntu 20.04 one.
 */
export function targetSupport(
    resources: VersionResources,
    platform: { family: DistroFamily; codename: string; arch: Arch },
): TargetSupport {
    const label = `${resources.edition === "percona" ? "Percona Server for MongoDB" : "MongoDB Community Edition"} ${resources.series}`;
    const forFamily = resources.targets.filter((target) => target.family === platform.family);
    const codenames = forFamily.flatMap((target) => target.codenames);
    if (!forFamily.length || !codenames.includes(platform.codename)) {
        const supported = resources.targets
            .map((target) => `${target.family} ${target.codenames.join("/")}`)
            .join(", ");
        return {
            ok: false,
            code: "UNSUPPORTED_OS",
            message: `${label} is not published for ${platform.family} ${platform.codename} — supported: ${supported}`,
        };
    }
    const arches = forFamily
        .filter((target) => target.codenames.includes(platform.codename))
        .flatMap((target) => target.arches);
    if (!arches.includes(platform.arch)) {
        return {
            ok: false,
            code: "UNSUPPORTED_ARCH",
            message:
                `${label} is not published for ${platform.family} ${platform.codename} on ${platform.arch} — ` +
                `supported architectures: ${arches.join(", ")}`,
        };
    }
    return { ok: true };
}

/** Throws `UNSUPPORTED_OS` / `UNSUPPORTED_ARCH` when the vendor has no build for this target. */
export function assertSupportedTarget(
    resources: VersionResources,
    platform: { family: DistroFamily; codename: string; arch: Arch },
): void {
    const support = targetSupport(resources, platform);
    if (!support.ok) throw new MdbError(support.message, support.code);
}
