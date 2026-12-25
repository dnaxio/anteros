import type { AppError, fn } from "../lib/error";
import type { Field } from "./field";
import type { HooksCollection } from "./hook";
import type Joi from "joi";
import type { Cookies } from "hono/types";
import type { Context } from "hono";
import type { useRest } from "../database/rest";
import type { jwt } from "../utils/func";
import type { ActionsApiList, ApiAccess, ApiActions } from "./api";
import type { Server as SocketIO } from "socket.io";
import type { CollectionReplicationConfig } from "./replication";

/** Context passed to a collection custom action (`define.Action`). */
export type CollectionActionContext = {
    rest: InstanceType<typeof useRest>;
    data: any;
    error: typeof fn.error;
    io: SocketIO;
    jwt: typeof jwt;
    token: {
        value: string | null;
        decoded: Record<string, unknown> | null;
        provided: boolean;
        expired: boolean;
    };
};

/** A custom action on a collection — `define.Action(fn)`. */
export type CollectionAction = (ctx: CollectionActionContext) => Promise<any>;

/**
 * One key of a declared index — several entries make a **compound** index.
 * The values are Mongo index kinds: `1` / `-1`, `'text'`, `'hashed'`,
 * `'2dsphere'`, `'2d'`.
 */
export type CollectionIndexKey = Record<string, 1 | -1 | "text" | "hashed" | "2dsphere" | "2d">;

/**
 * An index declared on a collection — compound key, unique, sparse, TTL…
 * Created at boot like the field indexes, and **only when missing** (same name
 * or same key pattern). A declared index wins over a field index that would
 * have the same keys.
 *
 * @example
 * ```ts
 * indexes: [
 *   { key: { tenantId: 1, status: 1, createdAt: -1 } },
 *   { key: { tenantId: 1, email: 1 }, unique: true, name: "tenant_email" },
 * ]
 * ```
 */
export type CollectionIndex = {
    key: CollectionIndexKey;
    /** Explicit name — defaults to Mongo's `field_1_field_-1` */
    name?: string;
    unique?: boolean | 1 | 0;
    sparse?: boolean | 1 | 0;
    /** TTL, in seconds — the document expires after this delay */
    expireAfterSeconds?: number;
    partialFilterExpression?: Record<string, any>;
};

export type Collection = {
    type?: "document" | "file";
    slug: string;
    /** Optional human-readable description of the collection (same as `Field.description`, exposed in the public config) */
    description?: string;
    studio?: {
        label?: string;
        info?: string;
    };
    hooks?: {
        beforeOperation?: HooksCollection['beforeOperation'];
        afterOperation?: HooksCollection['afterOperation'];
    },
    fields: Field[];
    /**
     * Extra indexes — compound keys, unique constraints, TTL, partial filters —
     * beyond the per-field `index` / `unique` / `indexOptions`. Created at boot,
     * only when missing.
     */
    indexes?: CollectionIndex[];
    api?: {
        access?: ApiAccess,
        auth?: {
            enabled: boolean;
            onLogin: (ctx: {
                rest: InstanceType<typeof useRest>;
                payload: any;
                error: typeof fn.error;
                jwt: typeof jwt;
                cookies: {
                    set: (name: string, value: string, options?: {
                        httpOnly?: boolean;
                        secure?: boolean;
                        maxAge?: number;
                        path?: string;
                        domain?: string;
                        sameSite?: 'lax' | 'strict' | 'none';
                    }) => any;
                    get: (name: string) => string | undefined;
                    delete: (name: string) => void;
                }
            }) => Promise<{
                token: string;
                data?: any;
            } | typeof fn.error>;
            onLogout?: (ctx: {
                rest: InstanceType<typeof useRest>;
                payload: any;
                error: typeof fn.error;
                jwt: typeof jwt;
                cookies: {
                    delete: (name: string) => void;
                }
            }) => Promise<void>;
        };
        privateFields?: (string | RegExp)[];
        readOnlyFields?: (string | RegExp)[];
    };
    actions?: {
        [key: string]: CollectionAction;
    };
    /** Per-collection query caching — default TTL for `useCache` queries on this collection */
    cache?: {
        enabled?: boolean;
        /** Default TTL for cached queries — human string ('5m', '2h') or ms */
        ttl?: string | number;
    };
    /** Opt-in one-way replication to destination databases — see `ReplicationConfig`. */
    replication?: CollectionReplicationConfig;
    /**
     * The tenant id of the collection
     * @type {string}
     */
    _tenant_?: string;
    _isTimeSerie_?: boolean;
    /** Drop MongoDB indexes for fields no longer in the schema (default: false) */
    purgeOrphanIndexes?: boolean;
    _isCollection_?: boolean;
    _schema_?: Joi.Schema;
    _schemaPartial_?: Joi.Schema;

}
