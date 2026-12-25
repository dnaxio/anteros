import { describe, it, expect, afterAll } from "bun:test";
import { Agent, define, v } from "../index";
import { fakeProvider, openaiStream, sse, type Fake } from "./fixtures/fake-provider";

/**
 * F16 — tool calls are streamed while their arguments are written: a `tool_call`
 * chunk per delta, with `argsText` carrying the partial JSON.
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
        id: "stream-tools",
        description: "A streaming test agent.",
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

/** A tool call whose arguments arrive in two chunks. */
function openaiToolStreamInParts(name: string, id = "call_1"): Response {
    return sse([
        JSON.stringify({
            choices: [{
                delta: {
                    tool_calls: [{ index: 0, id, type: "function", function: { name, arguments: "{\"q\":" } }],
                },
            }],
        }),
        JSON.stringify({
            choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: "\"paris\"}" } }] } }],
        }),
        JSON.stringify({ choices: [{ delta: {}, finish_reason: "tool_calls" }] }),
        "[DONE]",
    ]);
}

async function drain<T>(stream: AsyncIterable<T>): Promise<T[]> {
    const out: T[] = [];
    for await (const chunk of stream) out.push(chunk);
    return out;
}

describe("F16 — tool call arguments are streamed", () => {
    it("emits a tool_call chunk as the arguments build up", async () => {
        const provider = track(fakeProvider((_body, _req, hits) =>
            hits === 1 ? openaiToolStreamInParts("lookup") : openaiStream(["done"])));

        const lookup = define.Tool({
            id: "lookup",
            description: "Looks up something",
            inputSchema: v.object({ q: v.string().required() }),
            execute: async ({ q }: any) => ({ found: q }),
        });

        const agent = makeAgent({ tools: { lookup } }, { baseUrl: provider.url });
        const chunks = await drain(agent.stream("find paris").fullStream);

        const calls = chunks.filter((chunk: any) => chunk.type === "tool_call") as any[];
        expect(calls.length).toBe(2);
        expect(calls[0].toolCall.id).toBe("call_1");
        expect(calls[0].toolCall.name).toBe("lookup");
        expect(calls[0].toolCall.argsText).toBe("{\"q\":");
        expect(calls[1].toolCall.argsText).toBe("{\"q\":\"paris\"}");
        expect(calls[1].toolCall.args).toEqual({ q: "paris" });

        // The final tool result still carries the complete arguments
        const results = chunks.filter((chunk: any) => chunk.type === "tool_result") as any[];
        expect(results[0].toolResult.name).toBe("lookup");
        expect(results[0].toolResult.result).toEqual({ found: "paris" });
    });
});
