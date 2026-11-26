import { CommError } from './errors';
import { Heartbeat, type HeartbeatOptions } from './heartbeat';
import {
  normalizeRouteMap,
  resolveList,
  resolveRoute,
  validateRoute,
  type ListOptions,
  type Params,
  type ResolvedRequest,
  type RouteDefinition,
  type RouteMap,
} from './routes';

export interface Session {
  accessToken: string;
  refreshToken?: string;
  /** Unix time in seconds at which the access token expires. */
  expiresAt?: number;
  userId?: string;
}

export interface ClientOptions {
  /** Supabase project URL, e.g. `https://abcd1234.supabase.co`. */
  url: string;
  /** The project's anon / publishable key. Never put the service_role key in a client app. */
  anonKey: string;
  /** Routes to register up front. Accepts the bare map or `{ routes: {...} }`. */
  routes?: RouteMap | { routes: RouteMap };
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

export interface RequestOptions {
  /** Abort the request early. */
  signal?: AbortSignal;
  /** Override the client's timeout for this call. */
  timeoutMs?: number;
}

export interface StorageFile {
  name: string;
  id: string | null;
  updated_at: string | null;
  created_at: string | null;
  metadata: Record<string, unknown> | null;
}

type SessionListener = (session: Session | null) => void;

interface RawRequest extends RequestOptions {
  method: string;
  path: string;
  headers?: Record<string, string>;
  body?: unknown;
  /** Bearer token override; defaults to the session token or the anon key. */
  bearer?: string;
  route?: string;
}

function decodeJwtClaims(token: string): Record<string, unknown> | null {
  try {
    const part = token.split('.')[1];
    if (!part) return null;
    const base64 = part.replace(/-/g, '+').replace(/_/g, '/');
    const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4);
    const binary = atob(padded);
    const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
    return JSON.parse(new TextDecoder().decode(bytes)) as Record<string, unknown>;
  } catch {
    return null;
  }
}

function errorMessageFrom(body: unknown, fallback: string): string {
  if (typeof body === 'object' && body !== null) {
    const b = body as Record<string, unknown>;
    for (const key of ['message', 'error_description', 'msg', 'error']) {
      if (typeof b[key] === 'string' && b[key] !== '') return b[key] as string;
    }
  }
  return fallback;
}

export class CommClient {
  private readonly baseUrl: string;
  private readonly anonKey: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly getAccessToken?: ClientOptions['getAccessToken'];
  private readonly extraHeaders: Record<string, string>;
  private readonly routes = new Map<string, RouteDefinition>();
  private readonly sessionListeners = new Set<SessionListener>();
  private session: Session | null = null;
  private refreshing: Promise<Session> | null = null;

  constructor(options: ClientOptions) {
    if (!options || typeof options.url !== 'string' || !/^https?:\/\//.test(options.url)) {
      throw new CommError('INVALID_CONFIG', 'createClient: "url" must be your Supabase project URL');
    }
    if (typeof options.anonKey !== 'string' || options.anonKey === '') {
      throw new CommError('INVALID_CONFIG', 'createClient: "anonKey" is required');
    }
    const fetchImpl = options.fetch ?? globalThis.fetch;
    if (typeof fetchImpl !== 'function') {
      throw new CommError('INVALID_CONFIG', 'No fetch available: pass one via the "fetch" option');
    }
    this.baseUrl = options.url.replace(/\/+$/, '');
    this.anonKey = options.anonKey;
    this.fetchImpl = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
    this.timeoutMs = options.timeoutMs ?? 15000;
    this.getAccessToken = options.getAccessToken;
    this.extraHeaders = { ...options.headers };
    if (options.routes) this.addRoutes(options.routes);
    if (options.session) this.session = this.completeSession(options.session);
  }

  // ---- routes ---------------------------------------------------------------

  /** Registers (or replaces) one route. */
  addRoute(name: string, definition: RouteDefinition): this {
    validateRoute(name, definition);
    this.routes.set(name, { ...definition });
    return this;
  }

  /** Registers many routes at once. Accepts the bare map or `{ routes: {...} }`. */
  addRoutes(routes: RouteMap | { routes: RouteMap }): this {
    for (const [name, definition] of Object.entries(normalizeRouteMap(routes))) {
      this.addRoute(name, definition);
    }
    return this;
  }

  removeRoute(name: string): boolean {
    return this.routes.delete(name);
  }

  hasRoute(name: string): boolean {
    return this.routes.has(name);
  }

  routeNames(): string[] {
    return [...this.routes.keys()];
  }

  private routeOrThrow(name: string): RouteDefinition {
    const def = this.routes.get(name);
    if (!def) {
      throw new CommError('ROUTE_NOT_FOUND', `No route named "${name}" is registered`, { route: name });
    }
    return def;
  }

  // ---- fetching -------------------------------------------------------------

  /** Fetches a route. Resolves with the parsed JSON. */
  async get<T = unknown>(route: string, params: Params = {}, options: RequestOptions = {}): Promise<T> {
    const def = this.routeOrThrow(route);
    const userId = await this.currentUserId();
    const resolved = resolveRoute(route, def, params ?? {}, { userId });
    let data = await this.send(resolved, route, options);
    if (resolved.single) data = Array.isArray(data) ? (data[0] ?? null) : data;
    if (resolved.pick) {
      const column = resolved.pick;
      const pick = (row: unknown) =>
        typeof row === 'object' && row !== null ? ((row as Record<string, unknown>)[column] ?? null) : null;
      data = Array.isArray(data) ? data.map(pick) : pick(data);
    }
    return data as T;
  }

  /** Lists the files in the folder a storage route points at. */
  async list(
    route: string,
    params: Params = {},
    options: RequestOptions & ListOptions = {},
  ): Promise<StorageFile[]> {
    const def = this.routeOrThrow(route);
    const userId = await this.currentUserId();
    const resolved = resolveList(route, def, params ?? {}, { userId }, options);
    return (await this.send(resolved, route, options)) as StorageFile[];
  }

  /**
   * Inserts a row, or updates it when `onConflict` column(s) already match.
   * Used by the heartbeat's presence ping; exposed because it is handy.
   */
  async upsertRow(
    table: string,
    row: Record<string, unknown>,
    onConflict?: string,
    options: RequestOptions = {},
  ): Promise<void> {
    const query = onConflict ? `?on_conflict=${encodeURIComponent(onConflict)}` : '';
    await this.request({
      method: 'POST',
      path: `/rest/v1/${encodeURIComponent(table)}${query}`,
      headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
      body: row,
      ...options,
    });
  }

  private send(resolved: ResolvedRequest, route: string, options: RequestOptions): Promise<unknown> {
    return this.request({
      method: resolved.method,
      path: resolved.path,
      headers: resolved.headers,
      body: resolved.body,
      route,
      signal: options.signal,
      timeoutMs: options.timeoutMs,
    });
  }

  // ---- auth -----------------------------------------------------------------

  /** Signs in with email + password and keeps the session (auto-refreshed). */
  async signIn(email: string, password: string): Promise<Session> {
    const body = await this.authRequest('/auth/v1/token?grant_type=password', { email, password });
    return this.applyAuthResponse(body);
  }

  /** Exchanges the refresh token for a new access token. Called automatically when needed. */
  refreshSession(): Promise<Session> {
    if (this.refreshing) return this.refreshing;
    const refreshToken = this.session?.refreshToken;
    if (!refreshToken) {
      return Promise.reject(new CommError('NOT_AUTHENTICATED', 'No refresh token: sign in first'));
    }
    this.refreshing = this.authRequest('/auth/v1/token?grant_type=refresh_token', {
      refresh_token: refreshToken,
    })
      .then((body) => this.applyAuthResponse(body))
      .finally(() => {
        this.refreshing = null;
      });
    return this.refreshing;
  }

  /** Signs out on the server (best effort) and forgets the session. */
  async signOut(): Promise<void> {
    const token = this.session?.accessToken;
    if (token) {
      try {
        await this.request({ method: 'POST', path: '/auth/v1/logout', bearer: token });
      } catch {
        // The local session is dropped regardless.
      }
    }
    this.setSession(null);
  }

  /** Installs a saved session (or clears it with `null`). */
  setSession(session: Session | null): void {
    this.session = session ? this.completeSession(session) : null;
    for (const listener of [...this.sessionListeners]) listener(this.getSession());
  }

  getSession(): Session | null {
    return this.session ? { ...this.session } : null;
  }

  /** Id of the signed-in user, or `null`. */
  getUserId(): string | null {
    return this.session?.userId ?? null;
  }

  /** Called whenever the session changes (sign in, refresh, sign out). Persist it here. */
  onSessionChange(listener: SessionListener): () => void {
    this.sessionListeners.add(listener);
    return () => this.sessionListeners.delete(listener);
  }

  // ---- heartbeat ------------------------------------------------------------

  /** Creates a heartbeat bound to this client. Call `.start()` on it. */
  heartbeat(options: HeartbeatOptions = {}): Heartbeat {
    return new Heartbeat(this, options);
  }

  // ---- internals ------------------------------------------------------------

  private completeSession(session: Session): Session {
    if (!session.accessToken) {
      throw new CommError('INVALID_CONFIG', 'A session needs an "accessToken"');
    }
    const complete = { ...session };
    if (!complete.userId || !complete.expiresAt) {
      const claims = decodeJwtClaims(complete.accessToken);
      if (!complete.userId && typeof claims?.sub === 'string') complete.userId = claims.sub;
      if (!complete.expiresAt && typeof claims?.exp === 'number') complete.expiresAt = claims.exp;
    }
    return complete;
  }

  private applyAuthResponse(body: unknown): Session {
    const b = (body ?? {}) as Record<string, unknown>;
    if (typeof b.access_token !== 'string') {
      throw new CommError('AUTH_FAILED', 'Supabase did not return an access token', { details: body });
    }
    const user = b.user as { id?: unknown } | undefined;
    const now = Math.floor(Date.now() / 1000);
    this.setSession({
      accessToken: b.access_token,
      refreshToken: typeof b.refresh_token === 'string' ? b.refresh_token : undefined,
      expiresAt:
        typeof b.expires_at === 'number'
          ? b.expires_at
          : typeof b.expires_in === 'number'
            ? now + b.expires_in
            : undefined,
      userId: typeof user?.id === 'string' ? user.id : undefined,
    });
    return this.getSession()!;
  }

  private async authRequest(path: string, body: unknown): Promise<unknown> {
    try {
      return await this.request({ method: 'POST', path, body, bearer: this.anonKey });
    } catch (err) {
      if (err instanceof CommError && (err.code === 'HTTP_ERROR' || err.code === 'NOT_FOUND')) {
        throw new CommError('AUTH_FAILED', err.message, { status: err.status, details: err.details });
      }
      throw err;
    }
  }

  private async currentToken(): Promise<string> {
    if (this.getAccessToken) return (await this.getAccessToken()) || this.anonKey;
    const session = this.session;
    if (!session) return this.anonKey;
    const expiringSoon =
      session.expiresAt !== undefined && Date.now() / 1000 >= session.expiresAt - 60;
    if (expiringSoon && session.refreshToken) {
      return (await this.refreshSession()).accessToken;
    }
    return session.accessToken;
  }

  private async currentUserId(): Promise<string | undefined> {
    if (this.getAccessToken) {
      const token = await this.getAccessToken();
      const sub = token ? decodeJwtClaims(token)?.sub : undefined;
      return typeof sub === 'string' ? sub : undefined;
    }
    return this.session?.userId;
  }

  private async request(req: RawRequest): Promise<unknown> {
    const bearer = req.bearer ?? (await this.currentToken());
    const headers: Record<string, string> = {
      ...this.extraHeaders,
      apikey: this.anonKey,
      Authorization: `Bearer ${bearer}`,
      ...req.headers,
    };
    if (req.body !== undefined) headers['Content-Type'] = 'application/json';

    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, req.timeoutMs ?? this.timeoutMs);
    const onAbort = () => controller.abort();
    if (req.signal?.aborted) controller.abort();
    else req.signal?.addEventListener('abort', onAbort, { once: true });

    let status: number;
    let text: string;
    try {
      const response = await this.fetchImpl(this.baseUrl + req.path, {
        method: req.method,
        headers,
        body: req.body !== undefined ? JSON.stringify(req.body) : undefined,
        signal: controller.signal,
      });
      status = response.status;
      text = await response.text();
    } catch (err) {
      if (timedOut) {
        throw new CommError('TIMEOUT', `Request timed out: ${req.method} ${req.path}`, { route: req.route });
      }
      if (controller.signal.aborted) {
        throw new CommError('ABORTED', 'Request was aborted', { route: req.route });
      }
      throw new CommError('NETWORK_ERROR', `Network error: ${(err as Error)?.message ?? String(err)}`, {
        route: req.route,
        details: err,
      });
    } finally {
      clearTimeout(timer);
      req.signal?.removeEventListener('abort', onAbort);
    }

    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    let body: unknown = null;
    let parsed = true;
    if (text !== '') {
      try {
        body = JSON.parse(text);
      } catch {
        parsed = false;
        body = text;
      }
    }

    if (status < 200 || status >= 300) {
      const inner = (body as { statusCode?: unknown } | null)?.statusCode;
      const notFound = status === 404 || inner === '404' || inner === 404;
      throw new CommError(
        notFound ? 'NOT_FOUND' : 'HTTP_ERROR',
        errorMessageFrom(body, `Request failed with HTTP ${status}`),
        { status: notFound ? 404 : status, route: req.route, details: body },
      );
    }
    if (!parsed) {
      throw new CommError('INVALID_JSON', 'The response was not valid JSON', {
        status,
        route: req.route,
        details: text,
      });
    }
    return body;
  }
}

/** Creates a communication client. */
export function createClient(options: ClientOptions): CommClient {
  return new CommClient(options);
}
