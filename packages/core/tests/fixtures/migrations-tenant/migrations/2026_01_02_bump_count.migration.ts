import { define } from "../../../../index";

export default define.Migration({
    name: "2026_01_02_bump_count",
    up: async ({ rest }) => {
        await rest.bulkUpdate("items", [
            { updateMany: { filter: {}, update: { $set: { bumped: true } } } },
        ]);
    },
    down: async ({ rest }) => {
        await rest.bulkUpdate("items", [
            { updateMany: { filter: {}, update: { $unset: { bumped: "" } } } },
        ]);
    },
});
