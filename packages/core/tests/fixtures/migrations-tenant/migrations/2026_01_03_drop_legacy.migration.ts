import { define } from "../../../../index";

export default define.Migration({
    name: "2026_01_03_drop_legacy",
    // No `down`: dropping the legacy field is one-way.
    up: async ({ rest }) => {
        await rest.bulkUpdate("items", [
            { updateMany: { filter: {}, update: { $unset: { legacy: "" } } } },
        ]);
    },
});
