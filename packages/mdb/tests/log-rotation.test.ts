import { describe, it, expect } from "bun:test";
import { defaultConfig, formatConfig, parseConfig, setConfigValue } from "../lib/config";
import { MdbError } from "../lib/errors";
import { mongodConf } from "../lib/mongodConf";

/** `mongod.logRotate` → `systemLog.logRotate` (rename | reopen, reopen needs logAppend). */
describe("mongod.logRotate — the log rotation strategy", () => {
    it("defaults to rename, which leaves mongod.conf as it was", () => {
        const config = defaultConfig();
        expect(config.mongod.logRotate).toBe("rename");
        expect(formatConfig(config)).toContain('"logRotate": "rename"');
        expect(mongodConf(config)).not.toContain("logRotate");
    });

    it("accepts rename and reopen, refuses anything else", () => {
        const config = defaultConfig();
        setConfigValue(config, "mongod.logRotate", "reopen");
        expect(config.mongod.logRotate).toBe("reopen");

        setConfigValue(config, "mongod.logRotate", "rename");
        expect(config.mongod.logRotate).toBe("rename");

        for (const bad of ["daily", "REOPEN", "", "rename,reopen"]) {
            try {
                setConfigValue(defaultConfig(), "mongod.logRotate", bad);
                throw new Error(`expected ${JSON.stringify(bad)} to be rejected`);
            } catch (err) {
                expect(err).toBeInstanceOf(MdbError);
                expect((err as MdbError).code).toBe("CONFIG_INVALID");
                expect((err as MdbError).message).toContain("mongod.logRotate");
            }
        }
    });

    it("renders systemLog.logRotate: reopen in mongod.conf (logAppend stays true)", () => {
        const config = defaultConfig();
        config.mongod.logRotate = "reopen";
        const conf = mongodConf(config);
        expect(conf).toContain("systemLog:");
        expect(conf).toContain("logRotate: reopen");
        expect(conf).toContain("logAppend: true");
    });

    it("refuses reopen when logAppend is false — LOG_ROTATE_APPEND_REQUIRED", () => {
        const config = defaultConfig();
        config.mongod.logRotate = "reopen";
        config.mongod.logappend = false;
        try {
            mongodConf(config);
            throw new Error("expected reopen + logappend false to be refused");
        } catch (err) {
            expect(err).toBeInstanceOf(MdbError);
            expect((err as MdbError).code).toBe("LOG_ROTATE_APPEND_REQUIRED");
            expect((err as MdbError).message).toContain("logAppend: true");
        }
        // rename is fine without logAppend
        config.mongod.logRotate = "rename";
        expect(mongodConf(config)).toContain("logAppend: false");
    });

    it("round-trips logRotate through the JSON file", () => {
        const config = defaultConfig();
        setConfigValue(config, "mongod.logRotate", "reopen");
        const back = parseConfig(formatConfig(config));
        expect(back.mongod.logRotate).toBe("reopen");
    });

    it("keeps a legacy config.toml without the key on the rename default", () => {
        const config = parseConfig(`[mongod]\nport = 27020\nlogappend = true\n`);
        expect(config.mongod.logRotate).toBe("rename");
        expect(mongodConf(config)).not.toContain("logRotate");
    });
});
