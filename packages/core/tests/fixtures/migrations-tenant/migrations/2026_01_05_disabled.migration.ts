import { define } from "../../../../index";

export default define.Migration({
    name: "2026_01_05_disabled",
    enabled: false,
    up: async () => {
        throw new Error("a disabled migration must never run");
    },
});
