import { define } from "../../../../index";

export default define.Migration({
    name: "2026_01_04_add_currency",
    up: async ({ rest }) => {
        await rest.bulkUpdate("items", [
            { updateMany: { filter: {}, update: { $set: { currency: "XOF" } } } },
        ]);
    },
    down: async ({ rest }) => {
        await rest.bulkUpdate("items", [
            { updateMany: { filter: {}, update: { $unset: { currency: "" } } } },
        ]);
    },
});
