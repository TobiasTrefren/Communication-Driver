/** Every failure thrown by the driver is a CommError carrying one of these codes. */
type CommErrorCode = 'INVALID_CONFIG' | 'INVALID_ROUTE' | 'ROUTE_NOT_FOUND' | 'MISSING_PARAM' | 'INVALID_PARAM' | 'NOT_AUTHENTICATED' | 'AUTH_FAILED' | 'NOT_FOUND' | 'HTTP_ERROR' | 'NETWORK_ERROR' | 'TIMEOUT' | 'ABORTED' | 'INVALID_JSON';
interface CommErrorInfo {
    /** HTTP status code, when the error came from a response. */
    status?: number;
    /** Route name the error relates to, when known. */
    route?: string;
    /** Raw response body or underlying error. */
    details?: unknown;
}
declare class CommError extends Error {
    readonly code: CommErrorCode;
    readonly status?: number;
    readonly route?: string;
    readonly details?: unknown;
    constructor(code: CommErrorCode, message: string, info?: CommErrorInfo);
}
/** True for CommError instances, including ones that crossed an IPC or bundle boundary. */
declare function isCommError(err: unknown): err is CommError;

/** A value that can be substituted into a `{placeholder}`. */
type ParamValue = string | number | boolean;
/** Parameters passed to `get()` / `list()`. rpc routes may also receive objects and arrays. */
type Params = Record<string, unknown>;
/** A PostgREST filter expression such as `"eq.{id}"`, or a plain number/boolean (treated as `eq`). */
type FilterValue = string | number | boolean | Array<string | number | boolean>;
/** Rows from a database table or view (PostgREST). */
interface TableRoute {
    type: 'table';
    table: string;
    /** Postgres schema, when it is not the default `public`. */
    schema?: string;
    /** Columns to return, e.g. `"id,name,price"`. Defaults to `*`. */
    select?: string;
    /** Column -> PostgREST filter expression. */
    filters?: Record<string, FilterValue>;
    /** e.g. `"created_at.desc"`. */
    order?: string;
    limit?: number | string;
    offset?: number | string;
    /** Return the first row (or `null`) instead of an array. */
    single?: boolean;
    /** Return only this column's value (handy for a `jsonb` column holding a document). */
    pick?: string;
}
/** A JSON file in a Supabase Storage bucket. */
interface JsonRoute {
    type: 'json';
    bucket: string;
    path: string;
    /** Set for public buckets: uses the public (CDN cached) URL. */
    public?: boolean;
}
/** A JSON file that belongs to the signed-in user. `{userId}` is filled in automatically. */
interface UserJsonRoute {
    type: 'userJson';
    bucket: string;
    path: string;
}
/** A Postgres function exposed through PostgREST. */
interface RpcRoute {
    type: 'rpc';
    function: string;
    schema?: string;
    args?: Record<string, unknown>;
}
type RouteDefinition = TableRoute | JsonRoute | UserJsonRoute | RpcRoute;
type RouteMap = Record<string, RouteDefinition>;
interface ResolvedRequest {
    method: 'GET' | 'POST';
    /** Path and query, relative to the Supabase project URL. */
    path: string;
    headers: Record<string, string>;
    body?: unknown;
    single?: boolean;
    pick?: string;
}
interface ResolveContext {
    /** Id of the signed-in user, if any. */
    userId?: string;
}
/** Throws INVALID_ROUTE when a definition is malformed. */
declare function validateRoute(name: string, def: unknown): asserts def is RouteDefinition;
/** Turns a route + params into the HTTP request that fetches it. */
declare function resolveRoute(name: string, def: RouteDefinition, params?: Params, ctx?: ResolveContext): ResolvedRequest;
interface ListOptions {
    limit?: number;
    offset?: number;
}
/** Builds the Storage "list" request for a storage route whose path is a folder. */
declare function resolveList(name: string, def: RouteDefinition, params?: Params, ctx?: ResolveContext, options?: ListOptions): ResolvedRequest;

interface PresenceOptions {
    /** Unique id for this running app / device. */
    clientId: string;
    /** Table that receives the pings. Default `client_heartbeats`. */
    table?: string;
    /** Extra data stored with each ping. A function is re-evaluated every tick. */
    payload?: Record<string, unknown> | (() => Record<string, unknown>);
    /** Unique column used to update the existing row. Default `client_id`. */
    onConflict?: string;
}
interface HeartbeatOptions {
    /** Time between ticks. Default 5000. */
    intervalMs?: number;
    /** When set, every tick upserts an "online" row so the backend knows this client is alive. */
    presence?: PresenceOptions;
    /** Send one final "offline" ping inside `stop()`. Default true. */
    announceStop?: boolean;
    /** Called for every failed ping or fetch. The heartbeat keeps running. */
    onError?: (error: CommError) => void;
}
interface WatchOptions {
    /** Only call back when the data differs from the previous tick. Default true. */
    onlyOnChange?: boolean;
}
/**
 * Periodically pings Supabase and re-fetches watched routes.
 * Nothing is sent before `start()` or after the promise from `stop()` resolves.
 */
declare class Heartbeat {
    private readonly client;
    private readonly options;
    private readonly watches;
    private timer;
    private controller;
    private currentTick;
    private running;
    constructor(client: CommClient, options?: HeartbeatOptions);
    get isRunning(): boolean;
    /** Re-fetches `route` every tick and hands the data to `callback`. Returns an unwatch function. */
    watch<T = unknown>(route: string, params: Params | undefined, callback: (data: T) => void, options?: WatchOptions): () => void;
    /** Starts ticking. The first tick runs immediately. No-op when already running. */
    start(): this;
    /**
     * Stops ticking, aborts any request in flight, and (when presence is on)
     * sends a final "offline" ping. After the returned promise resolves the
     * heartbeat sends nothing more.
     */
    stop(): Promise<void>;
    private loop;
    private tick;
    private ping;
    private report;
}

interface Session {
    accessToken: string;
    refreshToken?: string;
    /** Unix time in seconds at which the access token expires. */
    expiresAt?: number;
    userId?: string;
}
interface ClientOptions {
    /** Supabase project URL, e.g. `https://abcd1234.supabase.co`. */
    url: string;
    /** The project's anon / publishable key. Never put the service_role key in a client app. */
    anonKey: string;
    /** Routes to register up front. Accepts the bare map or `{ routes: {...} }`. */
    routes?: RouteMap | {
        routes: RouteMap;
    };
    /** Custom fetch implementation. Defaults to the global `fetch`. */
    fetch?: typeof fetch;
    /** Per-request timeout. Default 15000. */
    timeoutMs?: number;
    /**
     * Use an access token managed elsewhere (e.g. by supabase-js). When set, the
     * driver's own signIn/refresh logic is bypassed and this is called per request.
     */
    getAccessToken?: () => string | null | undefined | Promise<string | null | undefined>;
    /** Restore a previously saved session. */
    session?: Session;
    /** Extra headers sent with every request. */
    headers?: Record<string, string>;
}
interface RequestOptions {
    /** Abort the request early. */
    signal?: AbortSignal;
    /** Override the client's timeout for this call. */
    timeoutMs?: number;
}
interface StorageFile {
    name: string;
    id: string | null;
    updated_at: string | null;
    created_at: string | null;
    metadata: Record<string, unknown> | null;
}
type SessionListener = (session: Session | null) => void;
declare class CommClient {
    private readonly baseUrl;
    private readonly anonKey;
    private readonly fetchImpl;
    private readonly timeoutMs;
    private readonly getAccessToken?;
    private readonly extraHeaders;
    private readonly routes;
    private readonly sessionListeners;
    private session;
    private refreshing;
    constructor(options: ClientOptions);
    /** Registers (or replaces) one route. */
    addRoute(name: string, definition: RouteDefinition): this;
    /** Registers many routes at once. Accepts the bare map or `{ routes: {...} }`. */
    addRoutes(routes: RouteMap | {
        routes: RouteMap;
    }): this;
    removeRoute(name: string): boolean;
    hasRoute(name: string): boolean;
    routeNames(): string[];
    private routeOrThrow;
    /** Fetches a route. Resolves with the parsed JSON. */
    get<T = unknown>(route: string, params?: Params, options?: RequestOptions): Promise<T>;
    /** Lists the files in the folder a storage route points at. */
    list(route: string, params?: Params, options?: RequestOptions & ListOptions): Promise<StorageFile[]>;
    /**
     * Inserts a row, or updates it when `onConflict` column(s) already match.
     * Used by the heartbeat's presence ping; exposed because it is handy.
     */
    upsertRow(table: string, row: Record<string, unknown>, onConflict?: string, options?: RequestOptions): Promise<void>;
    private send;
    /** Signs in with email + password and keeps the session (auto-refreshed). */
    signIn(email: string, password: string): Promise<Session>;
    /** Exchanges the refresh token for a new access token. Called automatically when needed. */
    refreshSession(): Promise<Session>;
    /** Signs out on the server (best effort) and forgets the session. */
    signOut(): Promise<void>;
    /** Installs a saved session (or clears it with `null`). */
    setSession(session: Session | null): void;
    getSession(): Session | null;
    /** Id of the signed-in user, or `null`. */
    getUserId(): string | null;
    /** Called whenever the session changes (sign in, refresh, sign out). Persist it here. */
    onSessionChange(listener: SessionListener): () => void;
    /** Creates a heartbeat bound to this client. Call `.start()` on it. */
    heartbeat(options?: HeartbeatOptions): Heartbeat;
    private completeSession;
    private applyAuthResponse;
    private authRequest;
    private currentToken;
    private currentUserId;
    private request;
}
/** Creates a communication client. */
declare function createClient(options: ClientOptions): CommClient;

export { type ClientOptions, CommClient, CommError, type CommErrorCode, type CommErrorInfo, type FilterValue, Heartbeat, type HeartbeatOptions, type JsonRoute, type ListOptions, type ParamValue, type Params, type PresenceOptions, type RequestOptions, type ResolvedRequest, type RouteDefinition, type RouteMap, type RpcRoute, type Session, type StorageFile, type TableRoute, type UserJsonRoute, type WatchOptions, createClient, isCommError, resolveList, resolveRoute, validateRoute };
