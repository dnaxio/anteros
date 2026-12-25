// Test fixture — `beforeBoot` never resolves (used to test beforeBootTimeout).
const calls: string[] = [];
(globalThis as any).__lcBootHang = calls;

export default {
    _isLifecycle_: true,
    enabled: true,
    beforeBootTimeout: 100,
    beforeBoot: async () => {
        calls.push("beforeBoot:start");
        await new Promise(() => { /* never resolves */ });
    },
};
