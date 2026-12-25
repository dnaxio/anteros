// Test fixture — a second tenant that must still boot after another one skipped.
const calls: string[] = [];
(globalThis as any).__lcSecond = calls;

export default {
    _isLifecycle_: true,
    enabled: true,
    beforeBoot: async () => { calls.push("beforeBoot"); },
    afterBoot: async () => { calls.push("afterBoot"); },
};
