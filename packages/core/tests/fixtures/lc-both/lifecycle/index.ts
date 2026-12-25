// Test fixture — the folder form when `lifecycle.ts` also exists (must not load).
export default {
    _isLifecycle_: true,
    enabled: true,
    beforeBoot: async () => { ((globalThis as any).__lcBoth ??= []).push("index"); },
};
