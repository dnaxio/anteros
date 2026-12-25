import { createHash, timingSafeEqual } from "node:crypto";
import { cfg } from "./config";

/**
 * The **metrics token** — what protects `GET /metrics` and the cluster
 * supervision endpoint (#54). Configured with `server.metrics.token`, or through
 * `ANTEROS_METRICS_TOKEN`. Unset → the details route is not mounted at all.
 */
export function metricsToken(): string | undefined {
    const configured = cfg.server.metrics?.token?.trim();
    if (configured) return configured;
    const env = Bun.env?.ANTEROS_METRICS_TOKEN ?? process.env?.ANTEROS_METRICS_TOKEN;
    return typeof env === "string" && env.trim() ? env.trim() : undefined;
}

/**
 * Constant-time comparison. Both values are hashed first, so the comparison also
 * hides their **length** — a plain `===` leaks it byte by byte.
 */
export function tokenMatches(provided: string | null | undefined, expected: string): boolean {
    if (!provided) return false;
    const a = createHash("sha256").update(provided).digest();
    const b = createHash("sha256").update(expected).digest();
    return timingSafeEqual(a, b);
}
