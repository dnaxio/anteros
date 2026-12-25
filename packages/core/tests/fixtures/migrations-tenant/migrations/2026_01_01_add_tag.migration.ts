import { define } from "../../../../index";

export default define.Migration({
    name: "2026_01_01_add_tag",
    up: async ({ rest }) => {
        await rest.bulkUpdate("items", [
            { updateMany: { filter: { tag: { $exists: false } }, update: { $set: { tag: "v1" } } } },
        ]);
    },
    down: async ({ rest }) => {
        await rest.bulkUpdate("items", [
            { updateMany: { filter: {}, update: { $unset: { tag: "" } } } },
        ]);
    },
});
