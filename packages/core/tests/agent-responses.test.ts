import { describe, it, expect, afterAll } from "bun:test";
import { Agent, define, v } from "../index";
import { resetResponsesState } from "../lib/providers";
import { at, fakeProvider, request, sse, type Fake } from "./fixtures/fake-provider";

/**
 * F01 — the **Responses** adapter (`protocol: 'openai-responses'`): items on the
 * wire, flat function tools, `text.format`, optional server-side state
 * (`previous_response_id`) and typed streaming.
 */

const fakes: Fake[] = [];
const track = <T extends Fake>(fake: T): T => (fakes.push(fake), fake);

afterAll(() => {
    for (const fake of fakes) fake.stop();
    resetResponsesState();
});

const USAGE = { input_tokens: 10, output_tokens: 3, total_tokens: 13 };

function responsesText(text: string, id = "resp_1"): Response {
    return Response.json({
        id,
        object: "response",
        status: "completed",
        model: "test-model",
        output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text }] }],
        usage: USAGE,
    });
}

function responsesTool(name: string, args: any, id = "resp_1", callId = "call_1"): Response {
    return Response.json({
        id,
        object: "response",
        status: "completed",
        model: "test-model",
        output: [
            { type: "reasoning", id: "rs_1", summary: [], encrypted_content: "enc" },
            { type: "function_call", id: "fc_1", call_id: callId, name, arguments: JSON.stringify(args) },
        ],
        usage: { input_tokens: 5, output_tokens: 2, total_tokens: 7 },
    });
}

function makeAgent(provider: Fake, options: Record<string, any> = {}, overrides: Record<string, any> = {}) {
    return new Agent({
        id: "resp",
        description: "A Responses agent.",
        instructions: "You are a test agent.",
        provider: {
            model: "test-model",
            apiKey: "test-key",
            protocol: "openai-responses",
            baseUrl: provider.url,
            options: { retries: 0, ...options },
        },
        tools: {
            echo: define.Tool({
                id: "echo",
                description: "Echoes the text",
                inputSchema: v.object({ text: v.string().required(), lang: v.string().optional() }),
                execute: async ({ text }) => ({ text }),
            }),
        },
        ...overrides,
    } as any);
}

describe("openai-responses — the wire", () => {
    it("sends instructions, input items and reads the output message", async () => {
        const provider = track(fakeProvider(() => responsesText("hello")));
        const result = await makeAgent(provider).generate("hi");

        expect(result.text).toBe("hello");
        expect(result.usage.inputTokens).toBe(10);
        expect(result.usage.outputTokens).toBe(3);

        const body = request(provider, 0).body;
        expect(body.model).toBe("test-model");
        expect(body.instructions).toBe("You are a test agent.");
        expect(body.store).toBe(false);
        expect(body.previous_response_id).toBeUndefined();
        expect(body.input).toEqual([{ role: "user", content: "hi" }]);
    });

    it("runs a tool round with flat function tools", async () => {
        const provider = track(fakeProvider((_body, _req, hits) =>
            hits === 1 ? responsesTool("echo", { text: "hi" }) : responsesText("done")));

        const result = await makeAgent(provider).generate("go");
        expect(result.text).toBe("done");

        const first = request(provider, 0).body;
        expect(first.tools[0]).toMatchObject({
            type: "function",
            name: "echo",
            description: "Echoes the text",
        });
        expect(first.tools[0].function).toBeUndefined();

        const second = request(provider, 1).body;
        const output = second.input.find((item: any) => item.type === "function_call_output");
        expect(output).toMatchObject({ type: "function_call_output", call_id: "call_1" });
        expect(output.output).toContain('<tool_output tool="echo" untrusted="true">');
        expect(output.output).toContain('{"text":"hi"}');
    });

    it("uses `text.format` for structured output, strict when asked", async () => {
        const provider = track(fakeProvider(() => responsesText('{"answer":"ok"}')));
        await makeAgent(provider, { strict: true })
            .generate("hi", { schema: v.object({ answer: v.string().required() }) });

        const format = request(provider, 0).body.text.format;
        expect(format.type).toBe("json_schema");
        expect(format.strict).toBe(true);
        expect(format.schema.additionalProperties).toBe(false);
        expect(format.schema.required).toEqual(["answer"]);
    });

    it("maps a reasoning response and echoes its items on the next turn", async () => {
        const provider = track(fakeProvider((_body, _req, hits) =>
            hits === 1 ? responsesTool("echo", { text: "hi" }) : responsesText("done")));

        const result = await makeAgent(provider).generate("go");
        expect(result.messages.find((message) => message.role === "assistant")?.thinking).toHaveLength(1);

        const second = request(provider, 1).body;
        expect(second.input.some((item: any) => item.type === "reasoning" && item.id === "rs_1")).toBe(true);
    });
});

describe("openai-responses — server-side state", () => {
    it("keeps `previous_response_id` and sends only the new turns", async () => {
        resetResponsesState();
        const provider = track(fakeProvider((_body, _req, hits) =>
            hits === 1 ? responsesText("one", "resp_1") : responsesText("two", "resp_2")));

        const agent = makeAgent(provider, { store: true });
        await agent.generate("first", { thread: "t1" });
        await agent.generate("second", { thread: "t1" });

        const first = request(provider, 0).body;
        expect(first.store).toBe(true);
        expect(first.previous_response_id).toBeUndefined();
        expect(first.input).toEqual([{ role: "user", content: "first" }]);

        const second = request(provider, 1).body;
        expect(second.store).toBe(true);
        expect(second.previous_response_id).toBe("resp_1");
        // The assistant turn already lives server-side: only the new user message goes
        expect(second.input).toEqual([{ role: "user", content: "second" }]);
    });

    it("forgets the state when the thread is cleared", async () => {
        resetResponsesState();
        const provider = track(fakeProvider((_body, _req, hits) =>
            responsesText(`r${hits}`, `resp_${hits}`)));

        const agent = makeAgent(provider, { store: true });
        await agent.generate("one", { thread: "t2" });
        await agent.clearMessages("t2");
        await agent.generate("two", { thread: "t2" });

        expect(request(provider, 1).body.previous_response_id).toBeUndefined();
    });
});

describe("openai-responses — streaming", () => {
    it("maps the typed SSE events to text and finish", async () => {
        const provider = track(fakeProvider(() => sse([
            JSON.stringify({ type: "response.created", response: { id: "resp_s1" } }),
            JSON.stringify({ type: "response.output_text.delta", delta: "hel" }),
            JSON.stringify({ type: "response.output_text.delta", delta: "lo" }),
            JSON.stringify({
                type: "response.completed",
                response: { id: "resp_s1", status: "completed", usage: USAGE },
            }),
        ])));

        const stream = await makeAgent(provider).stream("hi");
        expect(await stream.text).toBe("hello");
        expect((await stream.usage).inputTokens).toBe(10);
    });
});
