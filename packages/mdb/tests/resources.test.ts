import { describe, it, expect } from "bun:test";
import { MdbError } from "../lib/errors";
import { VERSION_RESOURCES, targetSupport, versionResources } from "../lib/resources";
import { SUPPORTED_SERIES } from "../lib/versions";

describe("install resources — mdb ships the versions", () => {
    it("one resource entry per supported series, for both editions", () => {
        expect(Object.keys(VERSION_RESOURCES).sort()).toEqual([
            "mongodb:8.0",
            "mongodb:8.3",
            "percona:8.0",
            "percona:8.3",
        ]);
        for (const series of SUPPORTED_SERIES) {
            for (const edition of ["mongodb", "percona"] as const) {
                const resources = versionResources(edition, series);
                expect(resources.edition).toBe(edition);
                expect(resources.series).toBe(series);
                expect(resources.prerequisites.length).toBeGreaterThan(0);
                expect(resources.packages.bundle).toBeTruthy();
                expect(resources.targets.length).toBeGreaterThan(0);
            }
        }
    });

    it("refuses a series mdb does not ship — VERSION_UNSUPPORTED", () => {
        try {
            versionResources("mongodb", "8.1");
            throw new Error("expected VERSION_UNSUPPORTED");
        } catch (err) {
            expect(err).toBeInstanceOf(MdbError);
            expect((err as MdbError).code).toBe("VERSION_UNSUPPORTED");
            expect((err as MdbError).message).toContain("mongodb 8.0");
        }
    });

    it("MongoDB repository resources: key 8.x, keyring, list file, per-family URL/component", () => {
        for (const series of ["8.0", "8.3"]) {
            const repo = versionResources("mongodb", series).repo;
            expect(repo.kind).toBe("mongodb");
            if (repo.kind !== "mongodb") return;
            // the server-8.0.asc key signs both the 8.0 and the 8.3 repository
            expect(repo.gpgKeyUrl).toBe("https://pgp.mongodb.com/server-8.0.asc");
            expect(repo.keyring).toBe("/usr/share/keyrings/mongodb-server-8.0.gpg");
            expect(repo.listFile).toBe(`/etc/apt/sources.list.d/mongodb-org-${series}.list`);
            expect(repo.baseUrl.debian).toBe("https://repo.mongodb.org/apt/debian");
            expect(repo.baseUrl.ubuntu).toBe("https://repo.mongodb.org/apt/ubuntu");
            expect(repo.component).toEqual({ debian: "main", ubuntu: "multiverse" });
        }
    });

    it("Percona repository resources: percona-release + psmdb-80 / psmdb-83", () => {
        const r80 = versionResources("percona", "8.0");
        const r83 = versionResources("percona", "8.3");
        expect(r80.repo).toMatchObject({ kind: "percona", repoName: "psmdb-80" });
        expect(r83.repo).toMatchObject({ kind: "percona", repoName: "psmdb-83" });
        if (r80.repo.kind === "percona") {
            expect(r80.repo.releaseUrl).toContain("percona-release_latest.$(lsb_release -sc)_all.deb");
        }
        expect(r80.prerequisites).toEqual(["gnupg", "curl", "wget", "lsb-release"]);
    });

    it("the packages that make the binaries: metapackage + components", () => {
        expect(versionResources("mongodb", "8.3").packages).toEqual({
            bundle: "mongodb-org",
            core: ["mongodb-org-database"],
            shell: ["mongodb-mongosh"],
            tools: ["mongodb-org-tools"],
        });
        expect(versionResources("percona", "8.0").packages).toEqual({
            bundle: "percona-server-mongodb",
            core: ["percona-server-mongodb-server", "percona-server-mongodb-mongos"],
            shell: ["percona-server-mongodb-shell"],
            tools: ["percona-server-mongodb-tools"],
        });
    });

    it("MongoDB Community: Debian 12 amd64 only, Ubuntu 20.04/22.04/24.04 amd64 + arm64", () => {
        const resources = versionResources("mongodb", "8.0");
        expect(targetSupport(resources, { family: "debian", codename: "bookworm", arch: "amd64" })).toEqual({ ok: true });
        expect(targetSupport(resources, { family: "ubuntu", codename: "noble", arch: "arm64" })).toEqual({ ok: true });

        const armDebian = targetSupport(resources, { family: "debian", codename: "bookworm", arch: "arm64" });
        expect(armDebian.ok).toBe(false);
        if (!armDebian.ok) expect(armDebian.code).toBe("UNSUPPORTED_ARCH");

        const trixie = targetSupport(resources, { family: "debian", codename: "trixie", arch: "amd64" });
        expect(trixie.ok).toBe(false);
        if (!trixie.ok) expect(trixie.code).toBe("UNSUPPORTED_OS");
    });

    it("Percona 8.0 covers Debian 12/13; 8.3 has no Ubuntu 20.04 build", () => {
        const p80 = versionResources("percona", "8.0");
        const p83 = versionResources("percona", "8.3");
        expect(targetSupport(p80, { family: "debian", codename: "trixie", arch: "arm64" })).toEqual({ ok: true });
        expect(targetSupport(p80, { family: "ubuntu", codename: "focal", arch: "amd64" })).toEqual({ ok: true });

        expect(targetSupport(p83, { family: "debian", codename: "trixie", arch: "arm64" })).toEqual({ ok: true });
        const focal = targetSupport(p83, { family: "ubuntu", codename: "focal", arch: "amd64" });
        expect(focal.ok).toBe(false);
        if (!focal.ok) {
            expect(focal.code).toBe("UNSUPPORTED_OS");
            expect(focal.message).toContain("ubuntu jammy/noble");
        }
    });
});
