import { describe, it, expect } from "bun:test";
import { Agent } from "../index";

/**
 * The Responses state key is built from `(agent, resource, thread)`. Each part
 * must be escaped: with `:` left raw, `("a:b", "c")` and `("a", "b:c")` map to
 * the same key and two conversations share one `previous_response_id`.
 */
describe("agent state keys — parts are escaped", () => {
    it("keeps (resource: 'a:b', thread: 'c') apart from (resource: 'a', thread: 'b:c')", async () => {
        const keys: string[] = [];
        const agent = new Agent({
            id: "keys",
            description: "State-key test.",
            instructions: "test",
            provider: { model: "test-model", apiKey: "test-key" },
            memory: {
                clear: async () => {},
                clearState: async (key: string) => { keys.push(key); },
            },
        } as any);

        await agent.clearMessages("b:c", { resource: "a" });
        await agent.clearMessages("c", { resource: "a:b" });

        expect(keys).toHaveLength(2);
        expect(keys[0]).not.toBe(keys[1]);
        expect(keys[0]).toContain("%3A");
        expect(keys[1]).toContain("%3A");
    });
});
