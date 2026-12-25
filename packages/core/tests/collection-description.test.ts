import { describe, it, expect } from "bun:test";
import { define } from "../lib/define";
import { cfg, safePublicConfig } from "../server/config";

describe("collection description", () => {
    it("is kept by define.Collection and exposed in the public config", () => {
        const col = define.Collection({ slug: "users", description: "Comptes utilisateurs", fields: [] });
        expect(col.description).toBe("Comptes utilisateurs");

        cfg.collections = [{ ...col, _tenant_: "v1" } as any];
        const publicCol = safePublicConfig().collections?.find(c => c.slug === "users");
        expect(publicCol?.description).toBe("Comptes utilisateurs");
    });

    it("is optional", () => {
        const col = define.Collection({ slug: "orders", fields: [] });
        expect(col.description).toBeUndefined();

        cfg.collections = [{ ...col, _tenant_: "v1" } as any];
        const publicCol = safePublicConfig().collections?.find(c => c.slug === "orders");
        expect(publicCol?.description).toBeUndefined();
    });

    it("is exposed for file collections too", () => {
        const fc = define.FileCollection({ slug: "photos", description: "Images", fields: [] });
        cfg.fileCollections = [{ ...fc, _tenant_: "v1" } as any];
        const publicFc = safePublicConfig().fileCollections?.find(f => f.slug === "photos");
        expect(publicFc?.description).toBe("Images");
    });
});
