import { describe, it, expect, afterAll } from "bun:test";
import { Agent, define, v } from "../index";
import { strictSchema } from "../lib/jsonSchema";
import { anthropicText, at, fakeProvider, openaiText, openaiTool, request, type Fake } from "./fixtures/fake-provider";

/**
 * F09 — **strict schemas**: every object closes its shape, every property is
 * required, an optional property becomes nullable, and the provider is asked for
 * `strict: true`. A gateway that refuses it is retried once without.
 */

const fakes: Fake[] = [];
const track = <T extends Fake>(fake: T): T => (fakes.push(fake), fake);

afterAll(() => {
    for (const fake of fakes) fake.stop();
});

const echo = () => define.Tool({
    id: "echo",
    description: "Echoes the text",
    inputSchema: v.object({
        text: v.string().required(),
        lang: v.string().optional(),
    }),
    execute: async ({ text }) => ({ text }),
});

function agent(provider: Fake, overrides: Record<string, any> = {}) {
    return new Agent({
        id: "strict",
        description: "A strict-schema agent.",
        instructions: "You are a test agent.",
        provider: {
            model: "test-model",
            apiKey: "test-key",
            baseUrl: provider.url,
            options: { retries: 0, strict: true, ...(overrides.provider?.options ?? {}) },
            ...(overrides.provider ?? {}),
        },
        tools: { echo: echo() },
        ...overrides,
    } as any);
}

describe("strictSchema", () => {
    it("closes objects, requires every property and makes optional ones nullable", () => {
        const out = strictSchema({
            type: "object",
            properties: {
                text: { type: "string" },
                lang: { type: "string", default: "fr" },
            },
            required: ["text"],
            additionalProperties: true,
        });

        expect(out.additionalProperties).toBe(false);
        expect(out.required.sort()).toEqual(["lang", "text"]);
        expect(out.properties.text).toEqual({ type: "string" });
        expect(out.properties.lang).toEqual({ anyOf: [{ type: "string" }, { type: "null" }] });
    });

    it("recurses into arrays", () => {
        const out = strictSchema({
            type: "object",
            properties: { items: { type: "array", items: { type: "object", properties: { id: { type: "string" } } } } },
            required: ["items"],
        });
        expect(out.properties.items.items.additionalProperties).toBe(false);
        expect(out.properties.items.items.required).toEqual(["id"]);
    });
});

describe("strict schemas on the wire", () => {
    it("sends `strict: true` and the normalized parameters", async () => {
        const provider = track(fakeProvider(() => openaiText("ok")));
        await agent(provider).generate("hi");

        const spec: any = at<any>(request(provider, 0).body.tools, 0).function;
        expect(spec.strict).toBe(true);
        expect(spec.parameters.additionalProperties).toBe(false);
        expect(spec.parameters.required.sort()).toEqual(["lang", "text"]);
        expect(spec.parameters.properties.lang.anyOf).toBeDefined();
    });

    it("sends a strict structured-output schema", async () => {
        const provider = track(fakeProvider(() => openaiText('{"answer":"ok"}', "stop")));
        await agent(provider).generate("hi", { schema: v.object({ answer: v.string().required() }) });

        const format = request(provider, 0).body.response_format;
        expect(format.type).toBe("json_schema");
        expect(format.json_schema.strict).toBe(true);
        expect(format.json_schema.schema.additionalProperties).toBe(false);
        expect(format.json_schema.schema.required).toEqual(["answer"]);
    });

    it("retries once without `strict` when the gateway refuses it", async () => {
        const provider = track(fakeProvider((_body, _req, hits) => hits === 1
            ? Response.json({ error: { message: "Unsupported parameter: 'strict'" } }, { status: 400 })
            : openaiText("ok")));

        const result = await agent(provider).generate("hi");

        expect(result.text).toBe("ok");
        expect(provider.hits()).toBe(2);
        expect(request(provider, 0).body.tools[0].function.strict).toBe(true);
        expect(request(provider, 1).body.tools[0].function.strict).toBeUndefined();
    });

    it("can be enabled per call — `provider.options` is merged", async () => {
        const provider = track(fakeProvider(() => openaiText("ok")));
        const loose = new Agent({
            id: "loose",
            description: "No strict by default.",
            instructions: "You are a test agent.",
            provider: { model: "test-model", apiKey: "test-key", baseUrl: provider.url, options: { retries: 0 } },
            tools: { echo: echo() },
        } as any);

        await loose.generate("hi", { provider: { options: { strict: true } } });
        expect(request(provider, 0).body.tools[0].function.strict).toBe(true);
    });

    it("leaves Anthropic schemas advisory", async () => {
        const provider = track(fakeProvider(() => anthropicText("ok")));
        await agent(provider, {
            provider: {
                model: "test-model",
                apiKey: "test-key",
                baseUrl: provider.url,
                protocol: "anthropic",
                options: { retries: 0, strict: true },
            },
        }).generate("hi");

        const spec: any = at<any>(request(provider, 0).body.tools, 0);
        expect(spec.strict).toBeUndefined();
        // No normalization: the optional property stays optional
        expect(spec.input_schema.required).toEqual(["text"]);
        expect(spec.input_schema.properties.lang.anyOf).toBeUndefined();
    });
});
