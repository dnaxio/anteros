import type { Tenant } from "../types/tenant";
import { cfg } from "../server/config";
import { useRest } from "./rest";
import { setupAuditCollection, resolveAuditRetention } from "./audit";
import { warnDriverConsequences } from "../lib/auditDriver";
async function syncTenants() {
    try {
        for await (let tenant of cfg.tenants ?? []) {
          let rest = new useRest({
            tenant_id: tenant.id,
            database: {
                    uri: tenant.database.uri,
                    options: {
                        // No client-side `timeoutMS`: the driver marks it deprecated and
                        // ignores it (removed in 8.0). A tenant can still set the
                        // supported timeouts (`serverSelectionTimeoutMS`, `socketTimeoutMS`,
                        // `connectTimeoutMS`) through `tenant.database.options`.
                        ...tenant.database.options,
                    },
                }
            })
            const { client, db } = await rest.connect()
            tenant.database.client = client
            tenant.database.db = db
            // One-off audit setup: legacy rename, query indexes, retention
            // (tenant config wins, `server.audit.retention` is the fallback)
            await setupAuditCollection(db, resolveAuditRetention(tenant))
            // A `file` / `quack` driver writes elsewhere: say what that costs, once
            warnDriverConsequences(tenant)
        }
    } catch (err: any) {
        console.error('Error bootstrapping tenants', cfg.debug ? err : err?.message)
        process.exit(1)
    }
}

function getTenant(tenantId: string): Tenant | null {
    let findTenant = cfg.tenants?.find(tenant => tenant.id == tenantId)
    if (findTenant) {
        return findTenant
    }
    return null
}

export {
    syncTenants,
    getTenant
}
