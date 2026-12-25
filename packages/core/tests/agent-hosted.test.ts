import { describe, it, expect, afterAll } from "bun:test";
import { Agent, define, v } from "../index";
import { InMemoryAgentMemory } from "../lib/agentMemory";
import { resetResponsesState } from "../lib/providers";
import { at, fakeProvider, request, sse, type Fake } from "./fixtures/fake-provider";

/**
 * F02a–c — hosted tools: `web_search`, `file_search` and `code_interpreter`.
 *
 * The provider runs them; our runtime must send the capability, keep the hosted
 * items in the transcript, surface their citations/artifacts, and never execute
 * them locally.
 */

const fakes: Fake[] = [];
const track = <T extends Fake>(fake: T): T => (fakes.push(fake), fake);
const USAGE = { input_tokens: 10, output_tokens: 4, total_tokens: 14 };

afterAll(() => {
    for (const fake of fakes) fake.stop();
});

function makeAgent(provider: Fake, capabilities: Record<string, any> = {}, overrides: Record<string, any> = {}, providerOptions: Record<string, any> = {}) {
    return new Agent({
        id: "hosted",
        description: "An agent with hosted tools.",
        instructions: "You are a test agent.",
        provider: {
            model: "test-model",
            apiKey: "test-key",
            protocol: "openai-responses",
            baseUrl: provider.url,
            options: { retries: 0, ...providerOptions },
            ...(Object.keys(capabilities).length ? { capabilities } : {}),
        },
        tools: {},
        ...overrides,
    } as any);
}

function responsesText(text: string, id = "resp_1"): Response {
    return Response.json({
        id,
        status: "completed",
        model: "test-model",
        output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text }] }],
        usage: USAGE,
    });
}

const response = (output: any[], text = "ok") => Response.json({
    id: "resp_1",
    status: "completed",
    model: "test-model",
    output: [
        ...output,
        {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text }],
        },
    ],
    usage: USAGE,
});

describe("F02a — web search", () => {
    it("declares the tool, keeps the hosted item and surfaces its citations", async () => {
        const provider = track(fakeProvider(() => Response.json({
            id: "resp_1",
            status: "completed",
            model: "test-model",
            output: [
                { type: "web_search_call", id: "ws_1", status: "completed", action: { type: "search", query: "lyon" } },
                {
                    type: "message",
                    role: "assistant",
                    content: [{
                        type: "output_text",
                        text: "21 °C à Lyon.",
                        annotations: [{ type: "url_citation", url: "https://exemple.com/meteo", title: "Météo Lyon", start_index: 0, end_index: 5 }],
                    }],
                },
            ],
            usage: USAGE,
        })));

        const agent = makeAgent(provider, { webSearch: true });
        const result = await agent.generate("Quelle météo à Lyon ?");

        expect(result.text).toBe("21 °C à Lyon.");
        expect(request(provider, 0).body.tools).toContainEqual({ type: "web_search" });
        expect(result.citations).toEqual([
            { kind: "url", url: "https://exemple.com/meteo", title: "Météo Lyon", startIndex: 0, endIndex: 5 },
        ]);

        const assistant = result.messages.find((message) => message.role === "assistant");
        expect(assistant?.providerItems?.[0]).toMatchObject({ type: "web_search_call", id: "ws_1" });

        // No local tool ran — the provider did the search
        expect(result.toolResults).toEqual([]);
    });

    it("replays the hosted item when the provider stores nothing", async () => {
        const provider = track(fakeProvider((_body, _req, hits) =>
            hits === 1
                ? response([{ type: "web_search_call", id: "ws_1", status: "completed" }], "premier")
                : response([], "second")));

        const agent = makeAgent(provider, { webSearch: true }, { memory: new InMemoryAgentMemory() });
        await agent.generate("un", { thread: "t1" });
        await agent.generate("deux", { thread: "t1" });

        const second = request(provider, 1).body;
        expect(second.input.some((item: any) => item.type === "web_search_call" && item.id === "ws_1")).toBe(true);
    });
});

describe("F02b — file search", () => {
    it("declares the vector stores and turns results into file citations", async () => {
        const provider = track(fakeProvider(() => response([{
            type: "file_search_call",
            id: "fs_1",
            status: "completed",
            queries: ["clause de résiliation"],
            results: [{ file_id: "file_1", filename: "contrat.pdf", score: 0.91, text: "Article 12 — résiliation…" }],
        }], "La clause est à l'article 12.")));

        const result = await makeAgent(provider, {
            fileSearch: { vectorStoreIds: ["vs_1"], maxResults: 3 },
        }).generate("Quelle est la clause ?");

        const body = request(provider, 0).body;
        expect(body.tools).toContainEqual({
            type: "file_search",
            vector_store_ids: ["vs_1"],
            max_num_results: 3,
        });
        expect(body.include).toContain("file_search_call.results");
        expect(result.citations).toEqual([{
            kind: "file",
            fileId: "file_1",
            filename: "contrat.pdf",
            score: 0.91,
            text: "Article 12 — résiliation…",
        }]);
    });
});

describe("F02c — code execution", () => {
    it("declares the interpreter and surfaces logs and image artifacts", async () => {
        const provider = track(fakeProvider(() => response([{
            type: "code_interpreter_call",
            id: "ci_1",
            status: "completed",
            code: "print(1)",
            outputs: [
                { type: "logs", logs: "1\n" },
                { type: "image", file_id: "file_img", mime_type: "image/png" },
            ],
        }], "Le résultat est 1.")));

        const result = await makeAgent(provider, { codeExecution: true }).generate("calcule");

        expect(request(provider, 0).body.tools).toContainEqual({
            type: "code_interpreter",
            container: { type: "auto" },
        });
        expect(result.artifacts).toEqual([
            { kind: "log", text: "1\n" },
            { kind: "image", fileId: "file_img", mimeType: "image/png" },
        ]);
    });
});

describe("hosted tools — streaming", () => {
    it("surfaces the citations of a streamed run", async () => {
        const provider = track(fakeProvider(() => sse([
            JSON.stringify({ type: "response.created", response: { id: "resp_s1" } }),
            JSON.stringify({ type: "response.output_text.delta", delta: "21 °C" }),
            JSON.stringify({
                type: "response.completed",
                response: {
                    id: "resp_s1",
                    status: "completed",
                    usage: USAGE,
                    output: [
                        { type: "web_search_call", id: "ws_1", status: "completed" },
                        {
                            type: "message",
                            role: "assistant",
                            content: [{
                                type: "output_text",
                                text: "21 °C",
                                annotations: [{ type: "url_citation", url: "https://exemple.com/meteo", title: "Météo" }],
                            }],
                        },
                    ],
                },
            }),
        ])));

        const stream = await makeAgent(provider, { webSearch: true }).stream("météo ?");
        expect(await stream.text).toBe("21 °C");
        expect(await stream.citations).toEqual([
            { kind: "url", url: "https://exemple.com/meteo", title: "Météo" },
        ]);
    });
});

describe("F02a — Anthropic server tools", () => {
    it("declares `web_search` and surfaces the result citations", async () => {
        const provider = track(fakeProvider(() => Response.json({
            id: "msg_1",
            type: "message",
            role: "assistant",
            model: "claude-test",
            content: [
                { type: "server_tool_use", id: "srv_1", name: "web_search", input: { query: "lyon" } },
                {
                    type: "web_search_tool_result",
                    tool_use_id: "srv_1",
                    content: [{ type: "web_search_result", url: "https://exemple.com/meteo", title: "Météo Lyon" }],
                },
                {
                    type: "text",
                    text: "21 °C à Lyon.",
                    citations: [{ type: "web_search_result_location", url: "https://exemple.com/meteo", title: "Météo Lyon", cited_text: "21 °C" }],
                },
            ],
            stop_reason: "end_turn",
            usage: { input_tokens: 5, output_tokens: 3 },
        })));

        const agent = new Agent({
            id: "claude",
            description: "Anthropic hosted tools.",
            instructions: "You are a test agent.",
            provider: {
                model: "claude-test",
                apiKey: "test-key",
                protocol: "anthropic",
                baseUrl: provider.url,
                options: { retries: 0 },
                capabilities: { webSearch: true },
            },
        } as any);

        const result = await agent.generate("météo ?");

        expect(result.text).toBe("21 °C à Lyon.");
        expect(request(provider, 0).body.tools).toContainEqual(
            expect.objectContaining({ type: "web_search_20250305", name: "web_search" }),
        );
        expect(result.citations?.some((citation) => citation.url === "https://exemple.com/meteo")).toBe(true);
        expect(result.usage.hosted).toMatchObject({ webSearch: 1 });
        const assistant = result.messages.find((message) => message.role === "assistant");
        expect(assistant?.providerItems?.some((item: any) => item.type === "server_tool_use")).toBe(true);
    });

    it("turns a code-execution result into log and file artifacts", async () => {
        const provider = track(fakeProvider(() => Response.json({
            id: "msg_2",
            type: "message",
            role: "assistant",
            content: [
                { type: "server_tool_use", id: "srv_2", name: "code_execution", input: { code: "print(1)" } },
                {
                    type: "bash_code_execution_tool_result",
                    tool_use_id: "srv_2",
                    content: {
                        type: "bash_code_execution_result",
                        stdout: "1\n",
                        stderr: "",
                        return_code: 0,
                        content: [{ type: "bash_code_execution_output", file_id: "file_out", mime_type: "image/png" }],
                    },
                },
                { type: "text", text: "Le résultat est 1." },
            ],
            stop_reason: "end_turn",
            usage: { input_tokens: 4, output_tokens: 2 },
        })));

        const agent = new Agent({
            id: "claude-code",
            description: "Anthropic code execution.",
            instructions: "You are a test agent.",
            provider: {
                model: "claude-test",
                apiKey: "test-key",
                protocol: "anthropic",
                baseUrl: provider.url,
                options: { retries: 0 },
                capabilities: { codeExecution: true },
            },
        } as any);

        const result = await agent.generate("calcule");

        expect(request(provider, 0).body.tools).toContainEqual(
            expect.objectContaining({ type: "code_execution_20250522", name: "code_execution" }),
        );
        expect(result.artifacts).toEqual([
            { kind: "log", text: "1\n" },
            { kind: "file", fileId: "file_out", mimeType: "image/png" },
        ]);
        expect(result.usage.hosted).toMatchObject({ codeExecution: 1 });
    });
});

describe("hosted tools — pricing", () => {
    it("adds the hosted calls to usage.hosted and usage.cost", async () => {
        const provider = track(fakeProvider(() => response([
            { type: "web_search_call", id: "ws_1", status: "completed" },
            { type: "file_search_call", id: "fs_1", status: "completed", results: [] },
            { type: "code_interpreter_call", id: "ci_1", status: "completed", outputs: [] },
        ], "ok")));

        const result = await makeAgent(provider, {
            webSearch: true,
            fileSearch: { vectorStoreIds: ["vs_1"] },
            codeExecution: true,
        }, {
            provider: {
                model: "test-model",
                apiKey: "test-key",
                protocol: "openai-responses",
                baseUrl: provider.url,
                options: {
                    retries: 0,
                    hostedPricing: { webSearch: 0.01, fileSearch: 0.02, codeExecution: 0.03 },
                },
                capabilities: { webSearch: true, fileSearch: { vectorStoreIds: ["vs_1"] }, codeExecution: true },
            },
        }).generate("cherche");

        expect(result.usage.hosted).toEqual({
            webSearch: 1,
            fileSearch: 1,
            codeExecution: 1,
            cost: 0.06,
        });
        expect(result.usage.cost).toBeCloseTo(0.06, 6);
    });
});

describe("Responses — durable state", () => {
    it("persists `previous_response_id` in the memory store, across agent instances", async () => {
        resetResponsesState();
        const memory = new InMemoryAgentMemory();
        const provider = track(fakeProvider((_body, _req, hits) =>
            responsesText(`r${hits}`, `resp_${hits}`)));

        const first = makeAgent(provider, {}, { memory }, { store: true });
        await first.generate("one", { thread: "t1" });

        const afterFirst = await memory.getState("__responses__:hosted::t1");
        expect(afterFirst?.value).toMatchObject({ responseId: "resp_1" });

        const second = makeAgent(provider, {}, { memory }, { store: true });
        await second.generate("two", { thread: "t1" });

        expect(request(provider, 1).body.previous_response_id).toBe("resp_1");
        const afterSecond = await memory.getState("__responses__:hosted::t1");
        expect(afterSecond?.value).toMatchObject({ responseId: "resp_2" });
    });
});

describe("hosted tools — unsupported protocols", () => {
    it("refuses the run on a protocol that cannot host the tool", async () => {
        const provider = track(fakeProvider(() => Response.json({
            id: "resp_1",
            status: "completed",
            output: [],
            usage: USAGE,
        })));

        const agent = new Agent({
            id: "plain",
            description: "A Chat Completions agent.",
            instructions: "You are a test agent.",
            provider: {
                model: "test-model",
                apiKey: "test-key",
                protocol: "openai",
                baseUrl: provider.url,
                options: { retries: 0 },
                capabilities: { webSearch: true },
            },
        } as any);

        await expect(agent.generate("hi")).rejects.toMatchObject({ code: "AGENT_CAPABILITY_UNSUPPORTED" });
        expect(provider.hits()).toBe(0);
    });
});
