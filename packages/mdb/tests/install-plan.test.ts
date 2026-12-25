import { describe, it, expect } from "bun:test";
import { parseOsRelease, platformFrom } from "../lib/detect";
import { parseMongoVersion } from "../lib/versions";
import { installCommand, installPlan, repoLine, uninstallPlan } from "../lib/install";
import { connectionString, serviceCommand, statusCommand } from "../lib/service";

const DEBIAN = platformFrom(parseOsRelease("ID=debian\nVERSION_CODENAME=bookworm\n"), "x64");
const UBUNTU = platformFrom(parseOsRelease("ID=ubuntu\nVERSION_CODENAME=noble\nUBUNTU_CODENAME=noble\n"), "x64");

describe("install plan — the official MongoDB 8.0 steps", () => {
    it("builds the Debian plan (key, repo line, apt update, install, start)", () => {
        const plan = installPlan({ platform: DEBIAN, version: parseMongoVersion("8.0") });
        expect(plan.map((s) => s.id)).toEqual(["prerequisites", "gpg-key", "apt-repo", "apt-update", "install", "mongod-conf", "start"]);

        const byId = Object.fromEntries(plan.map((s) => [s.id, s.command]));
        expect(byId["prerequisites"]).toBe("sudo apt-get install -y gnupg curl");
        expect(byId["gpg-key"]).toBe(
            "curl -fsSL https://pgp.mongodb.com/server-8.0.asc | sudo gpg --batch --yes -o /usr/share/keyrings/mongodb-server-8.0.gpg --dearmor",
        );
        expect(byId["apt-repo"]).toBe(
            'echo "deb [ signed-by=/usr/share/keyrings/mongodb-server-8.0.gpg ] https://repo.mongodb.org/apt/debian bookworm/mongodb-org/8.0 main" | sudo tee /etc/apt/sources.list.d/mongodb-org-8.0.list',
        );
        expect(byId["apt-update"]).toBe("sudo apt-get update");
        expect(byId["install"]).toBe("sudo apt-get install -y mongodb-org");
        expect(byId["start"]).toBe("sudo systemctl daemon-reload && sudo systemctl enable --now mongod");
    });

    it("uses the ubuntu repo with multiverse on Ubuntu", () => {
        expect(repoLine(UBUNTU, parseMongoVersion("8"))).toBe(
            "deb [ signed-by=/usr/share/keyrings/mongodb-server-8.0.gpg ] https://repo.mongodb.org/apt/ubuntu noble/mongodb-org/8.0 multiverse",
        );
    });

    it("installs the 8.3 series too — its own list file, the 8.x signing key", () => {
        const plan = installPlan({ platform: DEBIAN, version: parseMongoVersion("8.3") });
        const byId = Object.fromEntries(plan.map((s) => [s.id, s.command]));
        expect(byId["gpg-key"]).toContain("https://pgp.mongodb.com/server-8.0.asc");
        expect(byId["gpg-key"]).toContain("/usr/share/keyrings/mongodb-server-8.0.gpg");
        expect(byId["apt-repo"]).toContain("/etc/apt/sources.list.d/mongodb-org-8.3.list");
        expect(byId["apt-repo"]).toContain("bookworm/mongodb-org/8.3");
        expect(byId["install"]).toBe("sudo apt-get install -y mongodb-org");
        expect(plan.find((s) => s.id === "install")!.title).toContain("8.3");
    });

    it("installs the metapackage (latest of the series) — no patch is selected", () => {
        expect(installCommand(parseMongoVersion("8.0"))).toBe("sudo apt-get install -y mongodb-org");
    });

    it("refuses a target the vendor does not publish for — Debian arm64, Debian 13", () => {
        const armDebian = platformFrom(parseOsRelease("ID=debian\nVERSION_CODENAME=bookworm\n"), "arm64");
        const trixie = platformFrom(parseOsRelease("ID=debian\nVERSION_CODENAME=trixie\n"), "x64");

        try {
            installPlan({ platform: armDebian, version: parseMongoVersion("8.0") });
            throw new Error("expected UNSUPPORTED_ARCH");
        } catch (err: any) {
            expect(err.code).toBe("UNSUPPORTED_ARCH");
            expect(err.message).toContain("supported architectures: amd64");
        }
        try {
            installPlan({ platform: trixie, version: parseMongoVersion("8.0") });
            throw new Error("expected UNSUPPORTED_OS");
        } catch (err: any) {
            expect(err.code).toBe("UNSUPPORTED_OS");
            expect(err.message).toContain("supported: debian bookworm");
        }
    });

    it("accepts Ubuntu arm64 for MongoDB Community (both series)", () => {
        const ubuntuArm = platformFrom(parseOsRelease("ID=ubuntu\nVERSION_CODENAME=noble\nUBUNTU_CODENAME=noble\n"), "arm64");
        for (const series of ["8.0", "8.3"]) {
            const plan = installPlan({ platform: ubuntuArm, version: parseMongoVersion(series) });
            expect(plan.map((s) => s.id)).toContain("install");
        }
    });

    it("uses the configured service name", () => {
        const plan = installPlan({ platform: DEBIAN, version: parseMongoVersion("8"), serviceName: "mongod-test" });
        expect(plan.at(-1)!.command).toBe("sudo systemctl daemon-reload && sudo systemctl enable --now mongod-test");
    });

    it("uninstall stops, purges, deletes the data and removes the repo entry", () => {
        const plan = uninstallPlan({ version: parseMongoVersion("8.0"), dbpath: "/data/db" });
        expect(plan.map((s) => s.id)).toEqual(["stop", "purge", "repo", "data"]);
        expect(plan[0]!.command).toBe("sudo systemctl stop mongod");
        expect(plan[1]!.command).toBe("sudo apt-get purge -y 'mongodb-org*'");
        expect(plan[3]!.command).toBe("sudo rm -rf /data/db /var/log/mongodb");
        expect(plan[2]!.command).toContain("mongodb-org-8.0.list");
        expect(plan[2]!.command).toContain("mongodb-server-8.0.gpg");
    });
});

describe("service commands", () => {
    it("start / stop / restart call systemctl on the unit", () => {
        expect(serviceCommand("start")).toBe("sudo systemctl start mongod");
        expect(serviceCommand("stop", "mongod-x")).toBe("sudo systemctl stop mongod-x");
        expect(serviceCommand("restart")).toBe("sudo systemctl restart mongod");
    });

    it("status reads the unit without a pager and builds the connection string", () => {
        expect(statusCommand()).toBe("systemctl status mongod --no-pager");
        expect(connectionString(27017)).toBe("mongodb://127.0.0.1:27017");
        expect(connectionString(27018, "0.0.0.0")).toBe("mongodb://127.0.0.1:27018");
        expect(connectionString(27017, "10.0.0.5")).toBe("mongodb://10.0.0.5:27017");
    });
});
