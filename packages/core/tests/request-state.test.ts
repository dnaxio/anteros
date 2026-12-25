import { describe, it, expect } from "bun:test";
import { state } from "../index";
import { AppError } from "../lib/error";
import { asyncContextStorage, requestCtxStorage } from "../lib/asyncContextStorage";

describe("state", () => {
    it("is active inside a request context and supports set/get/has/delete", async () => {
        await asyncContextStorage.run(new Map(), async () => {
            expect(state.active).toBe(true);

            expect(state.set("user", "u1")).toBe(true);
            expect(state.get<string>("user")).toBe("u1");
            expect(state.has("user")).toBe(true);

            state.delete("user");
            expect(state.has("user")).toBe(false);
            expect(state.get("user")).toBeUndefined();
        });
    });

    it("require returns the stored value and throws STATE_MISSING otherwise", async () => {
        await asyncContextStorage.run(new Map(), async () => {
            state.set("count", 3);
            expect(state.require<number>("count")).toBe(3);

            let error: unknown;
            try {
                state.require("missing");
            } catch (err) {
                error = err;
            }
            expect(error).toBeInstanceOf(AppError);
            expect((error as AppError).code).toBe("STATE_MISSING");
            expect((error as AppError).status).toBe(500);
        });
    });

    it("works when destructured from state", async () => {
        await asyncContextStorage.run(new Map(), async () => {
            const { set, get, active } = state;

            expect(set("flavor", "vanilla")).toBe(true);
            expect(get<string>("flavor")).toBe("vanilla");
            expect(active).toBe(true);
        });
    });

    it("cannot see or clear the framework request keys", async () => {
        await asyncContextStorage.run(new Map(), async () => {
            requestCtxStorage.set("tenant_id", "t");
            requestCtxStorage.set("token", "secret");

            expect(state.get("tenant_id")).toBeUndefined();
            expect(state.get("token")).toBeUndefined();

            state.set("own", "value");
            state.clear();

            expect(state.has("own")).toBe(false);
            expect(requestCtxStorage.get("tenant_id")).toBe("t");
            expect(requestCtxStorage.get("token")).toBe("secret");
        });
    });

    it("run overlays nested values and restores them afterwards", async () => {
        await asyncContextStorage.run(new Map(), async () => {
            state.set("outer", "o");

            const result = await state.run({ inner: "i" }, () => {
                expect(state.get("outer")).toBe("o");
                expect(state.get("inner")).toBe("i");
                state.set("touched", "yes");
                return "done";
            });

            expect(result).toBe("done");
            expect(state.get("inner")).toBeUndefined();
            expect(state.has("touched")).toBe(false);
            expect(state.get("outer")).toBe("o");
        });
    });

    it("run supports async callbacks", async () => {
        const value = await state.run({ asyncKey: "a" }, async () => {
            await new Promise((resolve) => setTimeout(resolve, 1));
            return state.get<string>("asyncKey");
        });
        expect(value).toBe("a");
    });

    it("keeps two parallel run blocks isolated", async () => {
        const [a, b] = await Promise.all([
            state.run({ id: "a" }, async () => {
                await new Promise((resolve) => setTimeout(resolve, 10));
                return state.get<string>("id");
            }),
            state.run({ id: "b" }, async () => {
                await new Promise((resolve) => setTimeout(resolve, 1));
                return state.get<string>("id");
            }),
        ]);

        expect(a).toBe("a");
        expect(b).toBe("b");
    });

    it("is inert outside a request context", async () => {
        expect(state.active).toBe(false);
        expect(state.set("key", "value")).toBe(false);
        expect(state.get("key")).toBeUndefined();
        expect(state.has("key")).toBe(false);

        let error: unknown;
        try {
            state.require("key");
        } catch (err) {
            error = err;
        }
        expect((error as AppError).code).toBe("STATE_MISSING");

        const value = await state.run({ key: "value" }, () => state.get<string>("key"));
        expect(value).toBe("value");
        expect(state.active).toBe(false);
        expect(state.get("key")).toBeUndefined();
    });

    it("exposes the framework-prefilled data of an HTTP request", async () => {
        await asyncContextStorage.run(new Map(), async () => {
            const token = {
                value: "jwt-token",
                decoded: { sub: "u_1", tenant: "t_1" },
                provided: true,
                expired: false,
            };
            const meta = {
                request: { ip: "203.0.113.7", method: "POST", path: "/api/t_1/collections/orders", headers: {} },
                environment: "test",
            };
            requestCtxStorage.set("internal", false);
            requestCtxStorage.set("token", token);
            requestCtxStorage.set("meta", meta);
            requestCtxStorage.set("tenant_id", "t_1");
            requestCtxStorage.set("trace", { id: "trace-1" });

            expect(state.isInternal).toBe(false);
            expect(state.token).toEqual(token);
            expect(state.ip).toBe("203.0.113.7");
            expect(state.tenant).toBe("t_1");
            expect(state.traceId).toBe("trace-1");
            expect(state.meta).toBe(meta);

            // The token getter hands out a copy — mutating it changes nothing stored.
            (state.token as any).decoded.sub = "tampered";
            expect(requestCtxStorage.get<any>("token").decoded.sub).toBe("u_1");
        });
    });

    it("reports internal executions, and leaves HTTP-only values empty there", async () => {
        expect(state.isInternal).toBe(true);
        expect(state.token).toBeUndefined();
        expect(state.ip).toBeUndefined();

        await asyncContextStorage.run(new Map(), async () => {
            requestCtxStorage.set("internal", true);
            requestCtxStorage.set("tenant_id", "t_2");

            expect(state.isInternal).toBe(true);
            expect(state.token).toBeUndefined();
            expect(state.ip).toBeUndefined();
            expect(state.tenant).toBe("t_2");
        });
    });
});
