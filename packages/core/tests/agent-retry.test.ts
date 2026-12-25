import { describe, it, expect, afterAll } from "bun:test";
import { Agent } from "../index";
import { fakeProvider, openaiText, type Fake } from "./fixtures/fake-provider";

/**
 * F14 — Retry-After aware retries, jitter and the optional token bucket.
 */

const servers: Fake[] = [];
function track(fake: Fake): Fake {
    servers.push(fake);
    return fake;
}
afterAll(() => {
    for (const server of servers) server.stop();
});

function makeAgent(provider: Record<string, any> = {}) {
    return new Agent({
        id: "retry",
        description: "A retry test agent.",
        instructions: "Answer.",
        provider: {
            model: "test-model",
            apiKey: "test-key",
            protocol: "openai",
            options: { retries: 0 },
            ...provider,
        },
    } as any);
}

describe("F14 — retries aware of the rate limit", () => {
    it("waits the provider's Retry-After before retrying a 429", async () => {
        const provider = track(fakeProvider((_body, _req, hits) =>
            hits === 1
                ? new Response("busy", { status: 429, headers: { "retry-after": "1" } })
                : openaiText("ok")));

        const agent = makeAgent({ baseUrl: provider.url, options: { retries: 1 } });
        const started = Date.now();
        const result = await agent.generate("hi");

        expect(result.text).toBe("ok");
        expect(provider.hits()).toBe(2);
        expect(Date.now() - started).toBeGreaterThanOrEqual(950);
    });

    it("exposes the retryAfterMs on the error when retries are exhausted", async () => {
        const provider = track(fakeProvider(() =>
            new Response("busy", { status: 429, headers: { "retry-after": "2" } })));

        const agent = makeAgent({ baseUrl: provider.url, options: { retries: 0 } });

        await expect(agent.generate("hi")).rejects.toMatchObject({
            code: "AGENT_PROVIDER_ERROR",
            reason: { status: 429, retryAfterMs: 2000 },
        });
    });

    it("spaces the calls with the token bucket when `rateLimit` is set", async () => {
        const provider = track(fakeProvider(() => openaiText("ok")));
        const agent = makeAgent({
            baseUrl: provider.url,
            options: { retries: 0, rateLimit: { rpm: 600, burst: 1 } }, // 100 ms per token
        });

        await agent.generate("one");
        const started = Date.now();
        await agent.generate("two");

        expect(Date.now() - started).toBeGreaterThanOrEqual(80);
        expect(provider.hits()).toBe(2);
    });
});
