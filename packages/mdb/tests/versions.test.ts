import { describe, it, expect } from "bun:test";
import { SUPPORTED_SERIES, parseMongoVersion } from "../lib/versions";
import { MdbError } from "../lib/errors";

describe("MongoDB version — mdb controls the series", () => {
    it("accepts exactly the series mdb ships: 8.0 and 8.3, for both editions", () => {
        expect(SUPPORTED_SERIES).toEqual(["8.0", "8.3"]);
        for (const edition of ["mongodb", "percona"] as const) {
            expect(parseMongoVersion("8.0", edition)).toMatchObject({ major: 8, series: "8.0", label: "8.0" });
            expect(parseMongoVersion("8.3", edition)).toMatchObject({ series: "8.3", label: "8.3" });
        }
        expect(parseMongoVersion("v8.3")).toMatchObject({ series: "8.3" });
        // `8` is an alias of the default series
        expect(parseMongoVersion("8")).toMatchObject({ series: "8.0", label: "8.0" });
    });

    it("refuses a patch or a Debian revision — the series is what mdb pins", () => {
        for (const raw of ["8.0.12", "8.0.40-17.bullseye", "8.3.10-1.noble", "v8.0.4"]) {
            try {
                parseMongoVersion(raw);
                throw new Error(`should have thrown for ${raw}`);
            } catch (err: any) {
                expect(err).toBeInstanceOf(MdbError);
                expect(err.code).toBe("VERSION_INVALID");
                expect(err.message).toContain("supported versions: 8.0, 8.3");
                expect(err.message).toContain("not selectable");
            }
        }
    });

    it("refuses a series mdb does not ship — 8.1, 8.2", () => {
        for (const raw of ["8.1", "8.2"]) {
            try {
                parseMongoVersion(raw);
                throw new Error(`should have thrown for ${raw}`);
            } catch (err: any) {
                expect(err.code).toBe("VERSION_UNSUPPORTED");
                expect(err.message).toContain("supported versions: 8.0, 8.3");
            }
        }
    });

    it("refuses any other major — 7, 6, 9", () => {
        for (const raw of ["7", "7.0", "6.0", "9.0"]) {
            expect(() => parseMongoVersion(raw)).toThrow(MdbError);
            try {
                parseMongoVersion(raw);
            } catch (err: any) {
                expect(err.code).toBe("VERSION_UNSUPPORTED");
                expect(err.message).toContain("8.0, 8.3");
            }
        }
    });

    it("refuses something that is not a version", () => {
        for (const raw of ["", "latest", "8.0.x", "8.0.1.2", "foo"]) {
            expect(() => parseMongoVersion(raw)).toThrow(MdbError);
            try {
                parseMongoVersion(raw);
            } catch (err: any) {
                expect(err.code).toBe("VERSION_INVALID");
            }
        }
    });
});
