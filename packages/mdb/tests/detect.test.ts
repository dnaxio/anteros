import { describe, it, expect } from "bun:test";
import { debArch, parseOsRelease, platformFrom } from "../lib/detect";

const DEBIAN_12 = `PRETTY_NAME="Debian GNU/Linux 12 (bookworm)"
NAME="Debian GNU/Linux"
VERSION_ID="12"
VERSION="12 (bookworm)"
VERSION_CODENAME=bookworm
ID=debian
`;

const UBUNTU_24 = `PRETTY_NAME="Ubuntu 24.04.1 LTS"
NAME="Ubuntu"
VERSION_ID="24.04"
VERSION="24.04.1 LTS (Noble Numbat)"
VERSION_CODENAME=noble
ID=ubuntu
ID_LIKE=debian
UBUNTU_CODENAME=noble
`;

const MINT_22 = `PRETTY_NAME="Linux Mint 22"
NAME="Linux Mint"
VERSION_ID="22"
VERSION_CODENAME=wilma
ID=linuxmint
ID_LIKE="ubuntu debian"
UBUNTU_CODENAME=noble
`;

describe("detect — os-release", () => {
    it("parses the KEY=VALUE lines (quotes stripped)", () => {
        const os = parseOsRelease(DEBIAN_12);
        expect(os.id).toBe("debian");
        expect(os.versionCodename).toBe("bookworm");
        expect(os.prettyName).toBe("Debian GNU/Linux 12 (bookworm)");
        expect(parseOsRelease(UBUNTU_24).idLike).toEqual(["debian"]);
    });

    it("maps Debian to the debian repo (bookworm, main)", () => {
        expect(platformFrom(parseOsRelease(DEBIAN_12), "x64")).toEqual({
            family: "debian",
            id: "debian",
            codename: "bookworm",
            arch: "amd64",
            repoUrl: "https://repo.mongodb.org/apt/debian",
            component: "main",
        });
    });

    it("maps Ubuntu to the ubuntu repo (noble, multiverse)", () => {
        expect(platformFrom(parseOsRelease(UBUNTU_24), "arm64")).toMatchObject({
            family: "ubuntu",
            codename: "noble",
            arch: "arm64",
            repoUrl: "https://repo.mongodb.org/apt/ubuntu",
            component: "multiverse",
        });
    });

    it("follows the Ubuntu codename for a derivative (Linux Mint → noble)", () => {
        expect(platformFrom(parseOsRelease(MINT_22), "x64")).toMatchObject({ family: "ubuntu", codename: "noble" });
    });

    it("refuses another distribution and another architecture", () => {
        const fedora = parseOsRelease('ID=fedora\nVERSION_CODENAME=40\n');
        expect(() => platformFrom(fedora, "x64")).toThrow(/Unsupported system/);
        expect(() => platformFrom(parseOsRelease(DEBIAN_12), "riscv64")).toThrow(/Unsupported architecture/);
    });

    it("maps the runtime architecture to the Debian name", () => {
        expect(debArch("x64")).toBe("amd64");
        expect(debArch("arm64")).toBe("arm64");
        expect(debArch("ia32")).toBeNull();
    });
});
