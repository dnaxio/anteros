// Test fixture — the folder form (`lifecycle/index.ts`) instead of `lifecycle.ts`.
const calls: string[] = [];
(globalThis as any).__lcIndex = calls;

export default {
    _isLifecycle_: true,
    enabled: true,
    beforeBoot: async () => { calls.push("beforeBoot:index"); },
};
