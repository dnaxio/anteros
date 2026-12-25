import { describe, it, expect } from "bun:test";
import { defaultConfig, type MdbConfig } from "../lib/config";
import { MdbError } from "../lib/errors";
import {
    assertDatabaseName,
    assertNotAdminUser,
    assertUserName,
    createUserCommand,
    createUserScript,
    dropUserCommand,
    generateUserPassword,
    grantRolesCommand,
    listUsersCommand,
    parseUserList,
    parseUserRole,
    parseUserRoles,
    userAdminAuth,
} from "../lib/users";

function authConfig(): MdbConfig {
    const config = defaultConfig();
    config.auth.enabled = true;
    config.auth.username = "mdb_admin";
    config.auth.password = "admin-pw";
    return config;
}

describe("mdb user — add / list / drop / grant", () => {
    it("validates user and database names", () => {
        expect(assertUserName("app_user")).toBe("app_user");
        expect(assertUserName("svc.report-1")).toBe("svc.report-1");
        for (const bad of ["", "a b", "user'); db.dropDatabase(); //", "x".repeat(70)]) {
            try {
                assertUserName(bad);
                throw new Error(`expected ${JSON.stringify(bad)} to be refused`);
            } catch (err) {
                expect(err).toBeInstanceOf(MdbError);
                expect((err as MdbError).code).toBe("USER_NAME_INVALID");
            }
        }
        expect(assertDatabaseName("appdb")).toBe("appdb");
        expect(() => assertDatabaseName("app db")).toThrow();
        expect(() => assertDatabaseName("app.db")).toThrow();
    });

    it("parses roles: built-in on the user db, or role@db for a custom role", () => {
        expect(parseUserRole("readWrite", "appdb")).toEqual({ role: "readWrite", db: "appdb" });
        expect(parseUserRole("readWrite@otherdb", "appdb")).toEqual({ role: "readWrite", db: "otherdb" });
        expect(parseUserRole("myRole@otherDb", "appdb")).toEqual({ role: "myRole", db: "otherDb" });

        // a bare custom role is refused — no db to put it on
        try {
            parseUserRole("myRole", "appdb");
            throw new Error("expected a bare custom role to be refused");
        } catch (err) {
            expect((err as MdbError).code).toBe("USER_ROLE_INVALID");
        }

        for (const bad of ["", "read;db", "readWrite@", "@appdb", "a b@c"]) {
            expect(() => parseUserRole(bad, "appdb")).toThrow();
        }
    });

    it("parses repeated / comma-separated roles and refuses an empty list", () => {
        expect(parseUserRoles(["readWrite", "dbAdmin@appdb"], "appdb")).toEqual([
            { role: "readWrite", db: "appdb" },
            { role: "dbAdmin", db: "appdb" },
        ]);
        expect(parseUserRoles(["read,readWrite"], "appdb")).toHaveLength(2);
        try {
            parseUserRoles([], "appdb");
            throw new Error("expected an empty role list to be refused");
        } catch (err) {
            expect((err as MdbError).code).toBe("USER_ROLE_INVALID");
        }
    });

    it("generates a 24-char base64url password", () => {
        const password = generateUserPassword();
        expect(password).toMatch(/^[A-Za-z0-9_-]{24}$/);
        expect(generateUserPassword()).not.toBe(password);
    });

    it("createUserScript JSON-encodes the name, password and roles", () => {
        const script = createUserScript({
            name: "app_user",
            db: "appdb",
            roles: [{ role: "readWrite", db: "appdb" }],
            password: 'p"w',
        });
        expect(script).toContain(`db.getSiblingDB("appdb").createUser({`);
        expect(script).toContain(`user: "app_user"`);
        expect(script).toContain(`pwd: "p\\"w"`);
        expect(script).toContain(`roles: [{"role":"readWrite","db":"appdb"}]`);
    });

    it("createUserCommand uses the admin credentials when auth is enabled, none when it is off", () => {
        const withAuth = createUserCommand(authConfig(), {
            name: "app_user",
            db: "appdb",
            roles: [{ role: "readWrite", db: "appdb" }],
            password: "pw",
        });
        expect(withAuth.startsWith("mongosh --quiet --host 127.0.0.1 --port 27017")).toBe(true);
        expect(withAuth).toContain("--username 'mdb_admin'");
        expect(withAuth).toContain("--password 'admin-pw'");
        expect(withAuth).toContain("--authenticationDatabase 'admin'");
        expect(withAuth).toContain("createUser(");

        const noAuth = createUserCommand(defaultConfig(), {
            name: "app_user",
            db: "appdb",
            roles: [{ role: "readWrite", db: "appdb" }],
            password: "pw",
        });
        expect(noAuth).not.toContain("--username");
        expect(userAdminAuth(defaultConfig())).toBe("");
    });

    it("falls back to $MDB_ADMIN_PASSWORD when the config has no admin password", () => {
        const config = authConfig();
        config.auth.password = "";
        expect(userAdminAuth(config)).toContain(`--password "$MDB_ADMIN_PASSWORD"`);
    });

    it("listUsersCommand writes a getUsers() script that prints one JSON line", () => {
        const cmd = listUsersCommand(authConfig(), { db: "appdb" });
        expect(cmd).toContain("getUsers()");
        expect(cmd).toContain(`getSiblingDB("appdb")`);
        expect(cmd).toContain("JSON.stringify");
    });

    it("dropUserCommand / grantRolesCommand build the right scripts", () => {
        const drop = dropUserCommand(authConfig(), "app_user", { db: "appdb" });
        expect(drop).toContain(`--eval 'db.getSiblingDB("appdb").dropUser("app_user")'`);

        const grant = grantRolesCommand(authConfig(), "app_user", [{ role: "dbAdmin", db: "appdb" }], { db: "appdb" });
        expect(grant).toContain(`grantRolesToUser("app_user", [{"role":"dbAdmin","db":"appdb"}])`);
        expect(grant).toContain("--username 'mdb_admin'");
    });

    it("refuses to drop the admin user configured in [auth]", () => {
        try {
            assertNotAdminUser(authConfig(), "mdb_admin");
            throw new Error("expected the admin user to be protected");
        } catch (err) {
            expect(err).toBeInstanceOf(MdbError);
            expect((err as MdbError).code).toBe("USER_ADMIN_PROTECTED");
        }
        expect(() => assertNotAdminUser(authConfig(), "app_user")).not.toThrow();
    });

    it("parseUserList reads the getUsers() JSON line", () => {
        const output = [
            "app_user [direct: primary] appdb> ",
            `[{"user":"app_user","db":"appdb","roles":["readWrite@appdb","dbAdmin@appdb"]},{"user":"reader","db":"appdb","roles":["read@appdb"]}]`,
        ].join("\n");
        expect(parseUserList(output)).toEqual([
            { user: "app_user", db: "appdb", roles: ["readWrite@appdb", "dbAdmin@appdb"] },
            { user: "reader", db: "appdb", roles: ["read@appdb"] },
        ]);
        expect(parseUserList("Error: Authentication failed.")).toBeNull();
    });
});
