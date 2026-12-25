import { describe, it, expect, afterAll } from "bun:test";
import { Agent } from "../index";
import {
    fakeProvider,
    openaiText,
    openaiTool,
    request,
    type Fake,
} from "./fixtures/fake-provider";

/**
 * F10 — the generated `ask_user` tool: the model asks a question, the run pauses
 * with `finishReason: 'question_required'`, and the answer resumes it.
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
        id: "asker",
        description: "A test agent.",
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

describe("F10 — ask_user", () => {
    it("offers the `ask_user` tool when enabled", async () => {
        const provider = track(fakeProvider(() => openaiText("ok")));
        const agent = makeAgent({ askUser: true }, { baseUrl: provider.url });

        await agent.generate("hi");

        const tools = (request(provider, 0).body.tools ?? []).map((tool: any) => tool.function?.name);
        expect(tools).toContain("ask_user");
    });

    it("pauses for the question, and resumes with the answer", async () => {
        const provider = track(fakeProvider((_body, _req, hits) =>
            hits === 1
                ? openaiTool("ask_user", { question: "Quel hôtel ?", options: ["A", "B"] })
                : openaiText("Réservé à l'hôtel A.")));

        const agent = makeAgent({ askUser: true }, { baseUrl: provider.url });

        const paused = await agent.generate("Réserve un hôtel", { thread: "t1" });
        expect(paused.finishReason).toBe("question_required");
        expect(paused.pendingQuestions).toEqual([
            { toolCallId: "call_1", question: "Quel hôtel ?", options: ["A", "B"] },
        ]);
        expect(provider.hits()).toBe(1); // the model was not asked again

        const resumed = await agent.generate("", {
            thread: "t1",
            resume: { messages: paused.messages, answers: { call_1: "A" } },
        });

        expect(resumed.text).toBe("Réservé à l'hôtel A.");
        expect(resumed.toolResults[0]?.result).toEqual({ answer: "A" });
        expect(provider.hits()).toBe(2); // one model call for the resumed step
    });

    it("stays paused when the question has no answer yet", async () => {
        const provider = track(fakeProvider(() => openaiTool("ask_user", { question: "Où ?" })));
        const agent = makeAgent({ askUser: true }, { baseUrl: provider.url });

        const paused = await agent.generate("Voyage", { thread: "t1" });
        expect(paused.finishReason).toBe("question_required");

        const again = await agent.generate("", {
            thread: "t1",
            resume: { messages: paused.messages, answers: {} },
        });
        expect(again.finishReason).toBe("question_required");
        expect(again.pendingQuestions).toEqual([{ toolCallId: "call_1", question: "Où ?" }]);
    });

    it("is not offered when the option is unset", async () => {
        const provider = track(fakeProvider(() => openaiText("ok")));
        const agent = makeAgent({}, { baseUrl: provider.url });

        await agent.generate("hi");

        const tools = (request(provider, 0).body.tools ?? []).map((tool: any) => tool.function?.name);
        expect(tools).not.toContain("ask_user");
    });
});
