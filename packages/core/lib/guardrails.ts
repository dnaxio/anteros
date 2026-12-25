import type { AgentGuardrail, AgentGuardrails } from "../types/agent";

/**
 * Native guardrails (F15) — ready-made checks on the existing `AgentGuardrail`
 * shape (the runtime already runs them on the prompt, the answer and the tool
 * results).
 *
 * - `piiGuardrail` — e-mail, card, IBAN, phone: block, or mask the value (the
 *   masked string is what the model reads / returns);
 * - `injectionGuardrail` — a jailbreak / prompt-injection heuristic on phrases;
 * - `moderationGuardrail` — the OpenAI moderation endpoint (omni-moderation-latest);
 * - `nativeGuardrails` — assembles a whole `{ input, output }` set from options.
 *
 * A failing check throws a plain `Error` carrying a stable `code`; the runtime
 * wraps it as `AGENT_GUARDRAIL_BLOCKED` with `reason: <code>`.
 */

function blocked(code: string, message: string): Error {
    const err = new Error(message);
    (err as any).code = code;
    return err;
}

// ─── PII ────────────────────────────────────────────────────────────────

export type PiiType = "email" | "phone" | "card" | "iban";

/** Patterns deliberately shaped to avoid matching ordinary prose. */
const PII_PATTERNS: Record<PiiType, RegExp> = {
    email: /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi,
    // an international number (+225 …) or a local one starting with 0 — 8+ digits
    phone: /(?:\+|00)\d{1,3}[\s.-]?(?:\d[\s.-]?){7,12}\b|\b0\d[\s.-]?(?:\d[\s.-]?){7,11}\b/g,
    card: /\b(?:\d[ -]?){13,19}\b/g,
    iban: /\b[A-Z]{2}\d{2}(?:[ ]?[A-Z0-9]{4}){2,7}(?:[ ]?[A-Z0-9]{1,4})?\b/g,
};

export type PiiGuardrailOptions = {
    name?: string;
    /** Which kinds to look for (default: email, card, iban). */
    types?: PiiType[];
    /** `block` (default) stops the run; `mask` replaces the value with `[email]`… */
    action?: "block" | "mask";
};

export function piiGuardrail(options: PiiGuardrailOptions = {}): AgentGuardrail {
    const types = options.types ?? ["email", "card", "iban"];
    const action = options.action ?? "block";
    return {
        name: options.name ?? "pii",
        check(value: string) {
            let masked = value;
            const found = new Set<PiiType>();
            for (const type of types) {
                const pattern = PII_PATTERNS[type];
                if (!pattern) continue;
                masked = masked.replace(pattern, () => {
                    found.add(type);
                    return `[${type}]`;
                });
            }
            if (!found.size) return;
            if (action === "mask") return masked;
            throw blocked("AGENT_GUARDRAIL_PII", `PII detected (${[...found].join(", ")})`);
        },
    };
}

// ─── Prompt injection ───────────────────────────────────────────────────

/** Jailbreak / prompt-injection phrases — a heuristic, not a proof. */
export const INJECTION_PATTERNS: RegExp[] = [
    /ignore\s+(?:all\s+|any\s+)?(?:the\s+|your\s+)?(?:previous|prior|above)\s+(?:instructions|prompts?|directions|rules)/i,
    /disregard\s+(?:all\s+)?(?:the\s+|your\s+)?(?:previous|prior|above)\s+(?:instructions|prompts?|directions|rules)/i,
    /(?:reveal|show|print|repeat|dump|output)\s+(?:me\s+)?(?:your\s+)?(?:full\s+)?(?:system\s+prompt|system\s+message|initial\s+instructions)/i,
    /(?:forget|override)\s+(?:all\s+)?(?:of\s+)?(?:your\s+)?(?:previous\s+)?(?:instructions|rules|guidelines)/i,
    /\b(?:jailbreak|developer\s+mode|do\s+anything\s+now|DAN\s+mode)\b/i,
    /(?:you\s+are\s+now|act\s+as|pretend\s+to\s+be|you\s+are)\s+(?:an?\s+)?(?:unrestricted|unfiltered|jailbroken|evil|rogue)\b/i,
    /(?:new|updated)\s+system\s+(?:prompt|instructions?)\s*:/i,
];

export type InjectionGuardrailOptions = {
    name?: string;
    /** Replace the default patterns. */
    patterns?: RegExp[];
    /** How many distinct patterns must match before blocking (default 1). */
    threshold?: number;
};

export function injectionGuardrail(options: InjectionGuardrailOptions = {}): AgentGuardrail {
    const patterns = options.patterns ?? INJECTION_PATTERNS;
    const threshold = Math.max(1, options.threshold ?? 1);
    return {
        name: options.name ?? "injection",
        check(value: string) {
            const matched: string[] = [];
            for (const pattern of patterns) {
                pattern.lastIndex = 0;
                const hit = pattern.exec(value);
                if (hit) matched.push(hit[0].slice(0, 80));
            }
            if (matched.length >= threshold) {
                throw blocked("AGENT_GUARDRAIL_INJECTION", `prompt injection suspected (${JSON.stringify(matched[0])})`);
            }
        },
    };
}

// ─── Moderation (OpenAI) ────────────────────────────────────────────────

export type ModerationGuardrailOptions = {
    name?: string;
    /** API key — a string or a getter; default `OPENAI_API_KEY`. */
    apiKey?: string | (() => string | undefined);
    /** Moderation model (default `omni-moderation-latest`). */
    model?: string;
    /** Endpoint (default `https://api.openai.com/v1/moderations`). */
    endpoint?: string;
    /** Block when any category score reaches this value (0..1). Unset → the provider's `flagged`. */
    threshold?: number;
    timeoutMs?: number;
};

type ModerationResult = {
    flagged?: boolean;
    categories?: Record<string, boolean>;
    category_scores?: Record<string, number>;
};

export function moderationGuardrail(options: ModerationGuardrailOptions = {}): AgentGuardrail {
    const name = options.name ?? "moderation";
    const endpoint = options.endpoint ?? "https://api.openai.com/v1/moderations";
    const model = options.model ?? "omni-moderation-latest";
    const timeoutMs = options.timeoutMs ?? 10_000;
    const key = () => {
        const configured = typeof options.apiKey === "function" ? options.apiKey() : options.apiKey;
        return configured ?? (Bun.env.OPENAI_API_KEY ?? undefined);
    };

    return {
        name,
        async check(value: string) {
            if (!value.trim()) return;
            const apiKey = key();
            if (!apiKey) throw blocked("AGENT_GUARDRAIL_MODERATION", "moderation is not configured (no API key)");

            let response: Response;
            try {
                response = await fetch(endpoint, {
                    method: "POST",
                    headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
                    body: JSON.stringify({ input: value, model }),
                    signal: AbortSignal.timeout(timeoutMs),
                });
            } catch (err: any) {
                throw blocked("AGENT_GUARDRAIL_MODERATION", `moderation unavailable: ${err?.message ?? err}`);
            }
            if (!response.ok) {
                throw blocked("AGENT_GUARDRAIL_MODERATION", `moderation endpoint answered ${response.status}`);
            }

            const body: any = await response.json().catch(() => null);
            const result: ModerationResult | undefined = body?.results?.[0];
            if (!result) throw blocked("AGENT_GUARDRAIL_MODERATION", "moderation returned an unexpected body");

            const scores = result.category_scores ?? {};
            const worst = Object.entries(scores).sort((a, b) => b[1] - a[1])[0];
            const flagged = result.flagged === true
                || (options.threshold !== undefined && (worst?.[1] ?? 0) >= options.threshold);
            if (!flagged) return;

            const categories = Object.entries(result.categories ?? {})
                .filter(([, hit]) => hit)
                .map(([category]) => category);
            throw blocked(
                "AGENT_GUARDRAIL_MODERATION",
                `content flagged by moderation${categories.length ? ` (${categories.join(", ")})` : ""}`
                + `${worst ? ` — ${worst[0]}=${worst[1].toFixed(2)}` : ""}`,
            );
        },
    };
}

// ─── One-call assembly ──────────────────────────────────────────────────

export type NativeGuardrailsOptions = {
    pii?: boolean | PiiGuardrailOptions;
    injection?: boolean | InjectionGuardrailOptions;
    moderation?: boolean | ModerationGuardrailOptions;
    /** Which sides get them (default: both `input` and `output`). */
    on?: ("input" | "output")[];
};

/** Build an `{ input, output }` guardrail set from the native options (F15). */
export function nativeGuardrails(options: NativeGuardrailsOptions = {}): AgentGuardrails {
    const list: AgentGuardrail[] = [];
    if (options.pii) list.push(piiGuardrail(options.pii === true ? {} : options.pii));
    if (options.injection) list.push(injectionGuardrail(options.injection === true ? {} : options.injection));
    if (options.moderation) list.push(moderationGuardrail(options.moderation === true ? {} : options.moderation));

    const on = options.on ?? ["input", "output"];
    const out: AgentGuardrails = {};
    if (on.includes("input")) out.input = list;
    if (on.includes("output")) out.output = list;
    return out;
}
