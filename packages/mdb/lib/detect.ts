import { MdbError } from "./errors";

/**
 * Which Debian/Ubuntu platform the machine is — the input that decides the APT
 * repository line (Debian vs Ubuntu, and the distribution codename).
 *
 * Read from `/etc/os-release`, the standard source of distribution identity
 * (`ID`, `ID_LIKE`, `VERSION_CODENAME`, `UBUNTU_CODENAME`).
 */

export type DistroFamily = "debian" | "ubuntu";

export type Platform = {
    /** `debian` or `ubuntu` */
    family: DistroFamily;
    /** Distribution id from os-release (`debian`, `ubuntu`, `linuxmint`…) */
    id: string;
    /** The codename the APT repo is addressed by (`bookworm`, `noble`…) */
    codename: string;
    /** `amd64` or `arm64` */
    arch: "amd64" | "arm64";
    /** `https://repo.mongodb.org/apt/debian` or `…/ubuntu` */
    repoUrl: string;
    /** The repository component: `main` (Debian) or `multiverse` (Ubuntu) */
    component: "main" | "multiverse";
};

export type OsRelease = {
    id: string;
    idLike: string[];
    versionCodename: string;
    ubuntuCodename?: string;
    versionId?: string;
    prettyName?: string;
};

/** Parse the `KEY=VALUE` lines of an os-release file (quotes are optional). */
export function parseOsRelease(text: string): OsRelease {
    const values: Record<string, string> = {};
    for (const line of text.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith("#")) continue;
        const eq = trimmed.indexOf("=");
        if (eq <= 0) continue;
        const key = trimmed.slice(0, eq).trim();
        let value = trimmed.slice(eq + 1).trim();
        if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
            value = value.slice(1, -1);
        }
        values[key] = value;
    }
    return {
        id: (values.ID ?? "").toLowerCase(),
        idLike: (values.ID_LIKE ?? "").toLowerCase().split(/\s+/).filter(Boolean),
        versionCodename: values.VERSION_CODENAME ?? "",
        ...(values.UBUNTU_CODENAME ? { ubuntuCodename: values.UBUNTU_CODENAME } : {}),
        ...(values.VERSION_ID ? { versionId: values.VERSION_ID } : {}),
        ...(values.PRETTY_NAME ? { prettyName: values.PRETTY_NAME } : {}),
    };
}

/** Node/Bun architecture → the Debian architecture name. */
export function debArch(arch: string): "amd64" | "arm64" | null {
    if (arch === "x64" || arch === "amd64") return "amd64";
    if (arch === "arm64" || arch === "aarch64") return "arm64";
    return null;
}

/**
 * Map an os-release to the APT repository to use — or throw `UNSUPPORTED_OS`.
 * `arch` is the runtime architecture (`process.arch`).
 */
export function platformFrom(os: OsRelease, arch: string): Platform {
    const debianArch = debArch(arch);
    const name = os.prettyName ?? (os.id || "this system");

    if (os.id !== "debian" && os.id !== "ubuntu" && !os.idLike.includes("debian") && !os.idLike.includes("ubuntu")) {
        throw new MdbError(
            `Unsupported system '${name}' — mdb installs MongoDB Community Edition 8.x on Debian and Ubuntu only. See https://www.mongodb.com/docs/v8.0/tutorial/install-mongodb-on-debian/`,
            "UNSUPPORTED_OS",
        );
    }
    if (!debianArch) {
        throw new MdbError(
            `Unsupported architecture '${arch}' — MongoDB Community Edition is published for amd64 and arm64`,
            "UNSUPPORTED_ARCH",
        );
    }

    // Ubuntu derivatives (Linux Mint…) declare `ID_LIKE=ubuntu` and carry
    // `UBUNTU_CODENAME` — the codename of the Ubuntu release they follow.
    const isUbuntu = os.id === "ubuntu" || os.idLike.includes("ubuntu");
    if (isUbuntu) {
        const codename = os.ubuntuCodename ?? os.versionCodename;
        if (!codename) {
            throw new MdbError(`Cannot determine the Ubuntu codename from /etc/os-release (${name})`, "UNSUPPORTED_OS");
        }
        return {
            family: "ubuntu",
            id: os.id,
            codename,
            arch: debianArch,
            repoUrl: "https://repo.mongodb.org/apt/ubuntu",
            component: "multiverse",
        };
    }

    if (!os.versionCodename) {
        throw new MdbError(`Cannot determine the Debian codename from /etc/os-release (${name})`, "UNSUPPORTED_OS");
    }
    return {
        family: "debian",
        id: os.id,
        codename: os.versionCodename,
        arch: debianArch,
        repoUrl: "https://repo.mongodb.org/apt/debian",
        component: "main",
    };
}

/**
 * Read this machine's platform (`/etc/os-release` + `process.arch`).
 * `MDB_OS_RELEASE` overrides the file — handy to preview a plan for another distro.
 */
export async function detectPlatform(file = process.env.MDB_OS_RELEASE ?? "/etc/os-release"): Promise<Platform> {
    const handle = Bun.file(file);
    if (!(await handle.exists())) {
        throw new MdbError(`Cannot detect the system: ${file} is missing (Linux with systemd expected)`, "UNSUPPORTED_OS");
    }
    return platformFrom(parseOsRelease(await handle.text()), process.arch);
}
