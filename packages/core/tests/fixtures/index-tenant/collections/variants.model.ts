import { define } from "../../../../index";

// Reproduces the Mongo error `sparse: null is not convertible to bool`:
// an explicit `indexOptions.sparse: null` must be ignored (never sent to Mongo),
// and `unique` accepts the Mongo 1/0 style (coerced to a real boolean).
// Also declares compound / unique indexes and turns on the orphan purge, so the
// default `createdAt/updatedAt` index is not mistaken for an orphan.
export default define.Collection({
    slug: "variants",
    fields: [
        { name: "name", type: "string", index: true, indexOptions: { sparse: null as any } },
        { name: "sku", type: "string", unique: 1 },
        { name: "price", type: "number" },
    ],
    indexes: [
        { key: { name: 1, price: -1 } },
        { key: { sku: 1, name: 1 }, unique: true, name: "sku_name_unique" },
    ],
    purgeOrphanIndexes: true,
    api: { access: { "*": true } },
});
