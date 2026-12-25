// Test fixture — `beforeBoot` throws and the tenant opts into 'skip'.
const calls: string[] = [];
(globalThis as any).__lcSkip = calls;

export default {
    _isLifecycle_: true,
    enabled: true,
    beforeBootOnError: "skip",
    beforeBoot: async () => {
        calls.push("beforeBoot");
        throw new Error("skip-me");
    },
    afterBoot: async () => { calls.push("afterBoot"); },
};
