import { AsyncLocalStorage } from "async_hooks";
import { AppError } from "./error";

const asyncContextStorage = new AsyncLocalStorage<Map<string, unknown>>();

const REQUEST_STORAGE_PREFIX = ":::requestStorage:::";
const SESSION_STORAGE_PREFIX = "::sessionStorage::";
const STATE_USER_PREFIX = ":::state:user:::";

const requestCtxStorage = {
    set(key: string, value: unknown): void {
        asyncContextStorage.getStore()?.set(`${REQUEST_STORAGE_PREFIX}${key}`, value);
    },
    get<T = unknown>(key: string): T | undefined {
        return asyncContextStorage.getStore()?.get(`${REQUEST_STORAGE_PREFIX}${key}`) as T | undefined;
    },
    delete(key: string): void {
        asyncContextStorage.getStore()?.delete(`${REQUEST_STORAGE_PREFIX}${key}`);
    },
    clear(): void {
        asyncContextStorage.getStore()?.clear();
    }
};

interface SessionSetParams {
    state: {
        user: Record<string, unknown>;
        [key: string]: unknown;
    };
    role: string;
    token?: string;
    expireIn?: number;
}

interface SessionData {
    state: SessionSetParams["state"];
    uuid: string;
    role: string;
    token?: string;
    expireIn?: number;
    isAuth: boolean;
    _v: unknown;
}

const sessionCtxStorage = {
    set(params: SessionSetParams): void {
        const store = asyncContextStorage.getStore();
        if (!store) return;
        const data: SessionData = {
            state: params.state,
            uuid: crypto.randomUUID(),
            role: params.role,
            token: params.token,
            expireIn: params.expireIn,
            isAuth: !!params.state?.user && !!params.token,
            _v: undefined,
        };
        store.set(SESSION_STORAGE_PREFIX, data);
    },
    get(): SessionData | undefined {
        return asyncContextStorage.getStore()?.get(SESSION_STORAGE_PREFIX) as SessionData | undefined;
    },
    clear(): void {
        asyncContextStorage.getStore()?.delete(SESSION_STORAGE_PREFIX);
    }
};


/**
 * User-facing, request-scoped state living in the same `AsyncLocalStorage` store
 * as `requestCtxStorage`. Application values are prefixed with `STATE_USER_PREFIX`,
 * so the public store can never read, overwrite or clear the framework keys
 * (`tenant_id`, `token`, `internal`, `trace`, `meta`).
 *
 * Every method is a closure over the storage instance: destructuring works
 * without a `this` binding. The getters expose the data the framework prefilled
 * for an HTTP request (or an internal script).
 */
const userState = {
    /**
     * Stores a value in the current request context.
     *
     * @returns `true` when a context is open, `false` outside a request.
     */
    set<T>(key: string, value: T): boolean {
        const store = asyncContextStorage.getStore();
        if (!store) return false;
        store.set(`${STATE_USER_PREFIX}${key}`, value);
        return true;
    },

    /** Reads a value from the current request context. */
    get<T = unknown>(key: string): T | undefined {
        return asyncContextStorage.getStore()?.get(`${STATE_USER_PREFIX}${key}`) as T | undefined;
    },

    /**
     * Reads a mandatory value from the current request context.
     *
     * @throws {AppError} `STATE_MISSING` (status 500) when no context is open
     * or when the key has no value.
     */
    require<T = unknown>(key: string): T {
        const store = asyncContextStorage.getStore();
        if (!store) {
            throw new AppError("No active request context", { status: 500, code: "STATE_MISSING" });
        }
        const value = store.get(`${STATE_USER_PREFIX}${key}`);
        if (value === undefined) {
            throw new AppError(`Missing request state value: ${key}`, { status: 500, code: "STATE_MISSING" });
        }
        return value as T;
    },

    /** Tells whether a value is set in the current request context. */
    has(key: string): boolean {
        return asyncContextStorage.getStore()?.has(`${STATE_USER_PREFIX}${key}`) ?? false;
    },

    /** Removes a value from the current request context. */
    delete(key: string): void {
        asyncContextStorage.getStore()?.delete(`${STATE_USER_PREFIX}${key}`);
    },

    /** Removes every public `state` value; framework keys are left untouched. */
    clear(): void {
        const store = asyncContextStorage.getStore();
        if (!store) return;
        for (const key of [...store.keys()]) {
            if (key.startsWith(STATE_USER_PREFIX)) store.delete(key);
        }
    },

    /**
     * Runs `fn` in a context that overlays `values` on the current store
     * (copied when one exists) for the duration of the callback.
     */
    run<T>(values: Record<string, unknown>, fn: () => T | Promise<T>): Promise<T> {
        const store = new Map<string, unknown>(asyncContextStorage.getStore());
        for (const [key, value] of Object.entries(values)) {
            store.set(`${STATE_USER_PREFIX}${key}`, value);
        }
        return asyncContextStorage.run(store, async () => fn());
    },
};

/** The token of the current HTTP request, as the framework verified it. */
export type StateToken = {
    /** Raw bearer value, or `null` when absent or invalid. */
    value: string | null;
    decoded: Record<string, unknown> | null;
    provided: boolean;
    expired: boolean;
};

/** Public request-scoped state namespace. */
const state = Object.freeze({
    ...userState,

    /** Tells whether a request context is currently open. */
    get active(): boolean {
        return asyncContextStorage.getStore() !== undefined;
    },

    /** `false` for an external HTTP request; `true` for internal code and scripts. */
    get isInternal(): boolean {
        return requestCtxStorage.get<boolean>("internal") !== false;
    },

    /** The verified token of the current HTTP request (a copy — mutate nothing). */
    get token(): StateToken | undefined {
        const token = requestCtxStorage.get<StateToken>("token");
        if (!token) return undefined;
        return { ...token, decoded: token.decoded ? { ...token.decoded } : null };
    },

    /** Client IP of the current HTTP request. */
    get ip(): string | undefined {
        return requestCtxStorage.get<{ request?: { ip?: string } }>("meta")?.request?.ip;
    },

    /** Tenant of the current request or script, when one is selected. */
    get tenant(): string | undefined {
        return requestCtxStorage.get<string>("tenant_id");
    },

    /** Trace id of the current request — what the audit entries carry. */
    get traceId(): string | undefined {
        return requestCtxStorage.get<{ id?: string }>("trace")?.id;
    },

    /** The framework's request meta: request (`ip`, `method`, `path`, `headers`…) and environment. */
    get meta(): Record<string, any> | undefined {
        return requestCtxStorage.get<Record<string, any>>("meta");
    },
});

export { asyncContextStorage, requestCtxStorage, sessionCtxStorage, state };
