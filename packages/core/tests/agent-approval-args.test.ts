import { describe, it, expect, afterAll } from "bun:test";
import { Agent, define, v } from "../index";
import {
    fakeProvider,
    openaiText,
    openaiTool,
    openaiToolCalls,
    type Fake,
} from "./fixtures/fake-provider";

/**
 * F11 — an approval decision may carry **replacement arguments**, and a step's
 * decisions may be partial (some calls approved, the rest pauses again).
 */

const servers: Fake[] = [];
function track(fake: Fake): Fake {
    servers.push(fake);
    return fake;
}
afterAll(() => {
    for (const server of servers) server.stop();
});

function makeAgent(overrides: Record<string, any> = {}, provider: Record<string, any> = {}) {
    return new Agent({
        id: "approval-args",
        description: "An approval test agent.",
        instructions: "Answer.",
        provider: {
            model: "test-model",
            apiKey: "test-key",
            protocol: "openai",
            options: { retries: 0 },
            ...provider,
        },
        ...overrides,
    } as any);
}

describe("F11 — approval decisions with modified arguments", () => {
    it("runs the tool with the arguments the caller supplied", async () => {
        const calls: any[] = [];
        const refund = define.Tool({
            id: "refund",
            description: "Refunds an order",
            approval: true,
            inputSchema: v.object({ order: v.string().required(), amount: v.number().optional() }),
            execute: async (args: any) => {
                calls.push(args);
                return { refunded: args.order, amount: args.amount };
            },
        });

        const provider = track(fakeProvider((_body, _req, hits) =>
            hits === 1 ? openaiTool("refund", { order: "A-1", amount: 100 }) : openaiText("Refunded.")));
        const agent = makeAgent({ tools: { refund } }, { baseUrl: provider.url });

        const paused = await agent.generate("Refund A-1", { thread: "t1" });
        expect(paused.finishReason).toBe("approval_required");
        expect(calls).toEqual([]);

        const events: any[] = [];
        const resumed = await agent.generate("", {
            thread: "t1",
            onTrace: (event) => events.push(event),
            resume: {
                messages: paused.messages,
                decisions: { call_1: { allow: true, args: { order: "A-1", amount: 50 } } },
            },
        });

        expect(calls).toEqual([{ order: "A-1", amount: 50 }]);
        expect(resumed.text).toBe("Refunded.");
        expect(resumed.toolResults[0]?.argsModified).toBe(true);
        expect(resumed.toolResults[0]?.args).toEqual({ order: "A-1", amount: 50 });

        const toolStart = events.find((event) => event.type === "tool.start");
        expect(toolStart?.argsModified).toBe(true);
    });

    it("refuses the call when the decision says allow: false", async () => {
        const calls: any[] = [];
        const refund = define.Tool({
            id: "refund",
            description: "Refunds an order",
            approval: true,
            inputSchema: v.object({ order: v.string().required() }),
            execute: async (args: any) => {
                calls.push(args);
                return { ok: true };
            },
        });
        const provider = track(fakeProvider((_body, _req, hits) =>
            hits === 1 ? openaiTool("refund", { order: "A-1" }) : openaiText("Ok, cancelled.")));
        const agent = makeAgent({ tools: { refund } }, { baseUrl: provider.url });

        const paused = await agent.generate("Refund", { thread: "t1" });
        const resumed = await agent.generate("", {
            thread: "t1",
            resume: { messages: paused.messages, decisions: { call_1: { allow: false } } },
        });

        expect(calls).toEqual([]);
        expect(resumed.toolResults[0]?.error).toBe("Refused by the caller");
    });

    it("supports partial decisions — approved calls run, the rest pauses again", async () => {
        const calls: string[] = [];
        const refund = define.Tool({
            id: "refund",
            description: "Refunds an order",
            approval: true,
            inputSchema: v.object({ order: v.string().required() }),
            execute: async ({ order }: any) => {
                calls.push(order);
                return { refunded: order };
            },
        });
        const provider = track(fakeProvider((_body, _req, hits) =>
            hits === 1
                ? openaiToolCalls([{ name: "refund", args: { order: "A-1" }, id: "call_1" }, { name: "refund", args: { order: "A-2" }, id: "call_2" }])
                : openaiText("Done.")));
        const agent = makeAgent({ tools: { refund } }, { baseUrl: provider.url });

        const paused = await agent.generate("Refund two orders", { thread: "t1" });
        expect(paused.pendingApprovals?.map((p) => p.toolCallId).sort()).toEqual(["call_1", "call_2"]);

        // Only call_1 is decided: it runs, the run pauses again on call_2
        const half = await agent.generate("", {
            thread: "t1",
            resume: { messages: paused.messages, decisions: { call_1: true } },
        });
        expect(calls).toEqual(["A-1"]);
        expect(half.finishReason).toBe("approval_required");
        expect(half.pendingApprovals).toEqual([
            { toolCallId: "call_2", name: "refund", args: { order: "A-2" } },
        ]);

        const done = await agent.generate("", {
            thread: "t1",
            resume: { messages: half.messages, decisions: { call_2: true } },
        });
        expect(calls).toEqual(["A-1", "A-2"]);
        expect(done.text).toBe("Done.");
    });
});
