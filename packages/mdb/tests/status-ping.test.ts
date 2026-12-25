import { describe, it, expect } from "bun:test";
import { defaultConfig } from "../lib/config";
import { pingCommand } from "../lib/shell";
import { PING_TIMEOUT_SECONDS, pingLine, pingServer } from "../lib/status";
import type { DoctorExec } from "../lib/doctor";

const okExec = (out = "1\n", code = 0): DoctorExec => async () => ({ code, out });

describe("mdb status — the mongosh ping", () => {
    it("pingCommand wraps mongosh in `timeout N` when a timeout is given", () => {
        const cmd = pingCommand(defaultConfig(), { timeoutSeconds: 15 });
        expect(cmd.startsWith("timeout 15 mongosh ")).toBe(true);
        expect(cmd).toContain("ping: 1");

        // no timeout → the bare mongosh command (mdb shell --eval style)
        expect(pingCommand(defaultConfig()).startsWith("mongosh ")).toBe(true);
    });

    it("pingCommand carries the credentials when auth is enabled and a password is given", () => {
        const config = defaultConfig();
        config.auth.enabled = true;
        const cmd = pingCommand(config, { password: "s3cret", timeoutSeconds: PING_TIMEOUT_SECONDS });
        expect(cmd).toContain("--username 'mdb_admin'");
        expect(cmd).toContain("--authenticationDatabase 'admin'");
        expect(cmd).toContain("--password 's3cret'");
    });

    it("pingServer: `1` → ok", async () => {
        const result = await pingServer(defaultConfig(), { exec: okExec("1\n") });
        expect(result.state).toBe("ok");
        expect(pingLine(result)).toBe("✓ MongoDB responded (ping)");
    });

    it("pingServer: timeout or an error → fail with the first line of output", async () => {
        const timeout = await pingServer(defaultConfig(), {
            exec: async () => ({ code: 124, out: "" }),
        });
        expect(timeout.state).toBe("fail");
        expect(timeout.detail).toContain("124");

        const refused = await pingServer(defaultConfig(), {
            exec: async () => ({ code: 1, out: "MongoServerSelectionError: connect ECONNREFUSED 127.0.0.1:27017" }),
        });
        expect(refused.state).toBe("fail");
        expect(refused.detail).toContain("ECONNREFUSED");
        expect(pingLine(refused)).toContain("MongoDB does not respond");
    });

    it("pingServer: answers other than 1 are not ok (mongosh exit 0 but `0`)", async () => {
        const result = await pingServer(defaultConfig(), { exec: okExec("0\n") });
        expect(result.state).toBe("fail");
        expect(result.detail).toBe("0");
    });

    it("pingServer: auth enabled without a password → skipped, not a failure", async () => {
        const config = defaultConfig();
        config.auth.enabled = true;
        const result = await pingServer(config, { exec: okExec("1\n") });
        expect(result.state).toBe("skipped");
        expect(result.detail).toContain("no admin password");
        expect(pingLine(result)).toContain("ping not tested");
    });

    it("pingServer: mongosh missing → skipped with a clear message", async () => {
        const missing = await pingServer(defaultConfig(), {
            exec: async () => ({ code: 127, out: "timeout: failed to run command 'mongosh': No such file or directory" }),
        });
        expect(missing.state).toBe("skipped");
        expect(missing.detail).toContain("mongosh is not installed");
    });

    it("uses auth.password from the config when no password option is passed", async () => {
        const config = defaultConfig();
        config.auth.enabled = true;
        config.auth.password = "pw-from-config";
        let seen = "";
        const result = await pingServer(config, {
            exec: async (cmd) => {
                seen = cmd;
                return { code: 0, out: "1\n" };
            },
        });
        expect(result.state).toBe("ok");
        expect(seen).toContain("--password 'pw-from-config'");
    });

    it("retries without `timeout` when GNU timeout is missing (macOS dev machine)", async () => {
        const seen: string[] = [];
        const result = await pingServer(defaultConfig(), {
            exec: async (cmd) => {
                seen.push(cmd);
                if (cmd.startsWith("timeout ")) return { code: 127, out: "timeout: command not found" };
                return { code: 0, out: "1\n" };
            },
        });
        expect(result.state).toBe("ok");
        expect(seen).toHaveLength(2);
        expect(seen[0]!.startsWith("timeout 15 mongosh")).toBe(true);
        expect(seen[1]!.startsWith("mongosh ")).toBe(true);
    });
});
