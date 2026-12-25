// Test fixture — both forms exist; `lifecycle.ts` must win.
const calls: string[] = [];
(globalThis as any).__lcBoth = calls;

export default {
    _isLifecycle_: true,
    enabled: true,
    beforeBoot: async () => { calls.push("flat"); },
};
