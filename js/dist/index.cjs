"use strict";
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, { get: all[name], enumerable: true });
};
var __copyProps = (to, from, except, desc) => {
  if (from && typeof from === "object" || typeof from === "function") {
    for (let key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(to, key) && key !== except)
        __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
  }
  return to;
};
var __toCommonJS = (mod) => __copyProps(__defProp({}, "__esModule", { value: true }), mod);

// src/index.ts
var src_exports = {};
__export(src_exports, {
  CommClient: () => CommClient,
  CommError: () => CommError,
  Heartbeat: () => Heartbeat,
  createClient: () => createClient,
  isCommError: () => isCommError,
  resolveList: () => resolveList,
  resolveRoute: () => resolveRoute,
  validateRoute: () => validateRoute
});
module.exports = __toCommonJS(src_exports);

// src/errors.ts
var CommError = class extends Error {
  constructor(code, message, info = {}) {
    super(message);
    this.name = "CommError";
    this.code = code;
    this.status = info.status;
    this.route = info.route;
    this.details = info.details;
  }
};
function isCommError(err) {
  return typeof err === "object" && err !== null && err.name === "CommError" && typeof err.code === "string";
}

// src/heartbeat.ts
var Heartbeat = class {
  constructor(client, options = {}) {
    this.client = client;
    this.options = options;
    this.watches = /* @__PURE__ */ new Set();
    this.timer = null;
    this.controller = null;
    this.currentTick = null;
    this.running = false;
  }
  get isRunning() {
    return this.running;
  }
  /** Re-fetches `route` every tick and hands the data to `callback`. Returns an unwatch function. */
  watch(route, params, callback, options = {}) {
    const watch = {
      route,
      params: params ?? {},
      callback,
      onlyOnChange: options.onlyOnChange ?? true
    };
    this.watches.add(watch);
    return () => this.watches.delete(watch);
  }
  /** Starts ticking. The first tick runs immediately. No-op when already running. */
  start() {
    if (this.running) return this;
    this.running = true;
    this.controller = new AbortController();
    for (const watch of this.watches) watch.last = void 0;
    void this.loop();
    return this;
  }
  /**
   * Stops ticking, aborts any request in flight, and (when presence is on)
   * sends a final "offline" ping. After the returned promise resolves the
   * heartbeat sends nothing more.
   */
  async stop() {
    if (!this.running) return;
    this.running = false;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.controller?.abort();
    await this.currentTick;
    if (this.options.presence && (this.options.announceStop ?? true)) {
      try {
        await this.ping("offline", void 0, 3e3);
      } catch (err) {
        this.report(err);
      }
    }
  }
  async loop() {
    if (!this.running) return;
    this.currentTick = this.tick();
    await this.currentTick;
    this.currentTick = null;
    if (!this.running) return;
    this.timer = setTimeout(() => void this.loop(), this.options.intervalMs ?? 5e3);
  }
  async tick() {
    const signal = this.controller.signal;
    const jobs = [];
    if (this.options.presence) {
      jobs.push(this.ping("online", signal).catch((err) => this.report(err)));
    }
    for (const watch of [...this.watches]) {
      jobs.push(
        this.client.get(watch.route, watch.params, { signal }).then((data) => {
          if (!this.running || !this.watches.has(watch)) return;
          const serialized = JSON.stringify(data);
          if (watch.onlyOnChange && serialized === watch.last) return;
          watch.last = serialized;
          watch.callback(data);
        }).catch((err) => this.report(err))
      );
    }
    await Promise.all(jobs);
  }
  ping(status, signal, timeoutMs) {
    const presence = this.options.presence;
    const payload = typeof presence.payload === "function" ? presence.payload() : presence.payload;
    return this.client.upsertRow(
      presence.table ?? "client_heartbeats",
      { client_id: presence.clientId, status, payload: payload ?? {} },
      presence.onConflict ?? "client_id",
      { signal, timeoutMs }
    );
  }
  report(err) {
    const error = err instanceof CommError ? err : new CommError("NETWORK_ERROR", err?.message ?? String(err), { details: err });
    if (error.code === "ABORTED" && !this.running) return;
    try {
      this.options.onError?.(error);
    } catch {
    }
  }
};

// src/routes.ts
var ROUTE_TYPES = ["table", "json", "userJson", "rpc"];
function requireString(name, def, field) {
  if (typeof def[field] !== "string" || def[field] === "") {
    throw new CommError("INVALID_ROUTE", `Route "${name}" needs a non-empty string "${field}"`, {
      route: name
    });
  }
}
function validateRoute(name, def) {
  if (typeof name !== "string" || name === "") {
    throw new CommError("INVALID_ROUTE", "Route name must be a non-empty string");
  }
  if (typeof def !== "object" || def === null || Array.isArray(def)) {
    throw new CommError("INVALID_ROUTE", `Route "${name}" must be an object`, { route: name });
  }
  const d = def;
  if (typeof d.type !== "string" || !ROUTE_TYPES.includes(d.type)) {
    throw new CommError(
      "INVALID_ROUTE",
      `Route "${name}" has unknown type "${String(d.type)}" (expected one of: ${ROUTE_TYPES.join(", ")})`,
      { route: name }
    );
  }
  if (d.type === "table") {
    requireString(name, d, "table");
  } else if (d.type === "rpc") {
    requireString(name, d, "function");
  } else {
    requireString(name, d, "bucket");
    if (typeof d.path !== "string") {
      throw new CommError("INVALID_ROUTE", `Route "${name}" needs a string "path"`, { route: name });
    }
  }
}
function normalizeRouteMap(input) {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    throw new CommError("INVALID_ROUTE", "Routes must be an object of name -> definition");
  }
  const obj = input;
  const inner = obj.routes;
  if (typeof inner === "object" && inner !== null && !Array.isArray(inner) && !("type" in obj)) {
    return inner;
  }
  return obj;
}
var PLACEHOLDER = /\{(\w+)(\?)?\}/g;
var EXACT_PLACEHOLDER = /^\{(\w+)(\?)?\}$/;
function substitute(template, params, route) {
  let dropped = false;
  const out = template.replace(PLACEHOLDER, (_match, key, optional) => {
    const value = params[key];
    if (value === void 0 || value === null) {
      if (optional) {
        dropped = true;
        return "";
      }
      throw new CommError("MISSING_PARAM", `Route "${route}" needs the param "${key}"`, { route });
    }
    if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") {
      throw new CommError(
        "INVALID_PARAM",
        `Param "${key}" for route "${route}" must be a string, number or boolean`,
        { route }
      );
    }
    return String(value);
  });
  return dropped ? void 0 : out;
}
function storageSegments(template, params, route) {
  const raw = substitute(template, params, route);
  if (raw === void 0) {
    throw new CommError(
      "INVALID_ROUTE",
      `Route "${route}": optional placeholders are not allowed in storage paths`,
      { route }
    );
  }
  const segments = raw.split("/").filter((s) => s !== "");
  for (const segment of segments) {
    if (segment === "." || segment === ".." || segment.includes("\\")) {
      throw new CommError("INVALID_PARAM", `Route "${route}" resolved to an unsafe path`, { route });
    }
  }
  return segments;
}
function withUser(def, params, ctx, route) {
  const merged = { ...params };
  if (merged.userId === void 0 || merged.userId === null) {
    if (ctx.userId) merged.userId = ctx.userId;
    else delete merged.userId;
  }
  if (def.type === "userJson" && merged.userId === void 0) {
    throw new CommError(
      "NOT_AUTHENTICATED",
      `Route "${route}" reads a user file: sign in first or pass a "userId" param`,
      { route }
    );
  }
  return merged;
}
function profileHeader(schema, method) {
  if (!schema) return {};
  return method === "GET" ? { "Accept-Profile": schema } : { "Content-Profile": schema };
}
function resolveRoute(name, def, params = {}, ctx = {}) {
  const p = withUser(def, params, ctx, name);
  if (def.type === "table") {
    const query = [];
    const add = (key, value) => query.push(`${encodeURIComponent(key)}=${encodeURIComponent(value)}`);
    add("select", def.select ?? "*");
    for (const [column, filter] of Object.entries(def.filters ?? {})) {
      for (const item of Array.isArray(filter) ? filter : [filter]) {
        if (typeof item === "string") {
          const value = substitute(item, p, name);
          if (value !== void 0) add(column, value);
        } else {
          add(column, `eq.${item}`);
        }
      }
    }
    if (def.order !== void 0) {
      const order = substitute(def.order, p, name);
      if (order !== void 0) add("order", order);
    }
    let limit = def.limit !== void 0 ? substitute(String(def.limit), p, name) : void 0;
    if (def.single) limit = "1";
    if (limit !== void 0) add("limit", limit);
    if (def.offset !== void 0) {
      const offset = substitute(String(def.offset), p, name);
      if (offset !== void 0) add("offset", offset);
    }
    return {
      method: "GET",
      path: `/rest/v1/${encodeURIComponent(def.table)}?${query.join("&")}`,
      headers: profileHeader(def.schema, "GET"),
      single: def.single,
      pick: def.pick
    };
  }
  if (def.type === "rpc") {
    const body = {};
    for (const [key, value] of Object.entries(def.args ?? {})) {
      if (typeof value !== "string") {
        body[key] = value;
        continue;
      }
      const exact = EXACT_PLACEHOLDER.exec(value);
      if (exact) {
        const paramValue = p[exact[1]];
        if (paramValue === void 0 || paramValue === null) {
          if (exact[2]) continue;
          throw new CommError("MISSING_PARAM", `Route "${name}" needs the param "${exact[1]}"`, {
            route: name
          });
        }
        body[key] = paramValue;
      } else {
        const text = substitute(value, p, name);
        if (text !== void 0) body[key] = text;
      }
    }
    return {
      method: "POST",
      path: `/rest/v1/rpc/${encodeURIComponent(def.function)}`,
      headers: profileHeader(def.schema, "POST"),
      body
    };
  }
  const segments = storageSegments(def.path, p, name);
  if (segments.length === 0) {
    throw new CommError("INVALID_ROUTE", `Route "${name}" has an empty path`, { route: name });
  }
  const visibility = def.type === "json" && def.public ? "public/" : "";
  return {
    method: "GET",
    path: `/storage/v1/object/${visibility}${encodeURIComponent(def.bucket)}/${segments.map(encodeURIComponent).join("/")}`,
    headers: {}
  };
}
function resolveList(name, def, params = {}, ctx = {}, options = {}) {
  if (def.type !== "json" && def.type !== "userJson") {
    throw new CommError("INVALID_ROUTE", `Route "${name}" is not a storage route, so it cannot be listed`, {
      route: name
    });
  }
  const p = withUser(def, params, ctx, name);
  const segments = storageSegments(def.path, p, name);
  return {
    method: "POST",
    path: `/storage/v1/object/list/${encodeURIComponent(def.bucket)}`,
    headers: {},
    body: {
      prefix: segments.join("/"),
      limit: options.limit ?? 100,
      offset: options.offset ?? 0,
      sortBy: { column: "name", order: "asc" }
    }
  };
}

// src/client.ts
function decodeJwtClaims(token) {
  try {
    const part = token.split(".")[1];
    if (!part) return null;
    const base64 = part.replace(/-/g, "+").replace(/_/g, "/");
    const padded = base64 + "=".repeat((4 - base64.length % 4) % 4);
    const binary = atob(padded);
    const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return null;
  }
}
function errorMessageFrom(body, fallback) {
  if (typeof body === "object" && body !== null) {
    const b = body;
    for (const key of ["message", "error_description", "msg", "error"]) {
      if (typeof b[key] === "string" && b[key] !== "") return b[key];
    }
  }
  return fallback;
}
var CommClient = class {
  constructor(options) {
    this.routes = /* @__PURE__ */ new Map();
    this.sessionListeners = /* @__PURE__ */ new Set();
    this.session = null;
    this.refreshing = null;
    if (!options || typeof options.url !== "string" || !/^https?:\/\//.test(options.url)) {
      throw new CommError("INVALID_CONFIG", 'createClient: "url" must be your Supabase project URL');
    }
    if (typeof options.anonKey !== "string" || options.anonKey === "") {
      throw new CommError("INVALID_CONFIG", 'createClient: "anonKey" is required');
    }
    const fetchImpl = options.fetch ?? globalThis.fetch;
    if (typeof fetchImpl !== "function") {
      throw new CommError("INVALID_CONFIG", 'No fetch available: pass one via the "fetch" option');
    }
    this.baseUrl = options.url.replace(/\/+$/, "");
    this.anonKey = options.anonKey;
    this.fetchImpl = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
    this.timeoutMs = options.timeoutMs ?? 15e3;
    this.getAccessToken = options.getAccessToken;
    this.extraHeaders = { ...options.headers };
    if (options.routes) this.addRoutes(options.routes);
    if (options.session) this.session = this.completeSession(options.session);
  }
  // ---- routes ---------------------------------------------------------------
  /** Registers (or replaces) one route. */
  addRoute(name, definition) {
    validateRoute(name, definition);
    this.routes.set(name, { ...definition });
    return this;
  }
  /** Registers many routes at once. Accepts the bare map or `{ routes: {...} }`. */
  addRoutes(routes) {
    for (const [name, definition] of Object.entries(normalizeRouteMap(routes))) {
      this.addRoute(name, definition);
    }
    return this;
  }
  removeRoute(name) {
    return this.routes.delete(name);
  }
  hasRoute(name) {
    return this.routes.has(name);
  }
  routeNames() {
    return [...this.routes.keys()];
  }
  routeOrThrow(name) {
    const def = this.routes.get(name);
    if (!def) {
      throw new CommError("ROUTE_NOT_FOUND", `No route named "${name}" is registered`, { route: name });
    }
    return def;
  }
  // ---- fetching -------------------------------------------------------------
  /** Fetches a route. Resolves with the parsed JSON. */
  async get(route, params = {}, options = {}) {
    const def = this.routeOrThrow(route);
    const userId = await this.currentUserId();
    const resolved = resolveRoute(route, def, params ?? {}, { userId });
    let data = await this.send(resolved, route, options);
    if (resolved.single) data = Array.isArray(data) ? data[0] ?? null : data;
    if (resolved.pick) {
      const column = resolved.pick;
      const pick = (row) => typeof row === "object" && row !== null ? row[column] ?? null : null;
      data = Array.isArray(data) ? data.map(pick) : pick(data);
    }
    return data;
  }
  /** Lists the files in the folder a storage route points at. */
  async list(route, params = {}, options = {}) {
    const def = this.routeOrThrow(route);
    const userId = await this.currentUserId();
    const resolved = resolveList(route, def, params ?? {}, { userId }, options);
    return await this.send(resolved, route, options);
  }
  /**
   * Inserts a row, or updates it when `onConflict` column(s) already match.
   * Used by the heartbeat's presence ping; exposed because it is handy.
   */
  async upsertRow(table, row, onConflict, options = {}) {
    const query = onConflict ? `?on_conflict=${encodeURIComponent(onConflict)}` : "";
    await this.request({
      method: "POST",
      path: `/rest/v1/${encodeURIComponent(table)}${query}`,
      headers: { Prefer: "resolution=merge-duplicates,return=minimal" },
      body: row,
      ...options
    });
  }
  send(resolved, route, options) {
    return this.request({
      method: resolved.method,
      path: resolved.path,
      headers: resolved.headers,
      body: resolved.body,
      route,
      signal: options.signal,
      timeoutMs: options.timeoutMs
    });
  }
  // ---- auth -----------------------------------------------------------------
  /** Signs in with email + password and keeps the session (auto-refreshed). */
  async signIn(email, password) {
    const body = await this.authRequest("/auth/v1/token?grant_type=password", { email, password });
    return this.applyAuthResponse(body);
  }
  /** Exchanges the refresh token for a new access token. Called automatically when needed. */
  refreshSession() {
    if (this.refreshing) return this.refreshing;
    const refreshToken = this.session?.refreshToken;
    if (!refreshToken) {
      return Promise.reject(new CommError("NOT_AUTHENTICATED", "No refresh token: sign in first"));
    }
    this.refreshing = this.authRequest("/auth/v1/token?grant_type=refresh_token", {
      refresh_token: refreshToken
    }).then((body) => this.applyAuthResponse(body)).finally(() => {
      this.refreshing = null;
    });
    return this.refreshing;
  }
  /** Signs out on the server (best effort) and forgets the session. */
  async signOut() {
    const token = this.session?.accessToken;
    if (token) {
      try {
        await this.request({ method: "POST", path: "/auth/v1/logout", bearer: token });
      } catch {
      }
    }
    this.setSession(null);
  }
  /** Installs a saved session (or clears it with `null`). */
  setSession(session) {
    this.session = session ? this.completeSession(session) : null;
    for (const listener of [...this.sessionListeners]) listener(this.getSession());
  }
  getSession() {
    return this.session ? { ...this.session } : null;
  }
  /** Id of the signed-in user, or `null`. */
  getUserId() {
    return this.session?.userId ?? null;
  }
  /** Called whenever the session changes (sign in, refresh, sign out). Persist it here. */
  onSessionChange(listener) {
    this.sessionListeners.add(listener);
    return () => this.sessionListeners.delete(listener);
  }
  // ---- heartbeat ------------------------------------------------------------
  /** Creates a heartbeat bound to this client. Call `.start()` on it. */
  heartbeat(options = {}) {
    return new Heartbeat(this, options);
  }
  // ---- internals ------------------------------------------------------------
  completeSession(session) {
    if (!session.accessToken) {
      throw new CommError("INVALID_CONFIG", 'A session needs an "accessToken"');
    }
    const complete = { ...session };
    if (!complete.userId || !complete.expiresAt) {
      const claims = decodeJwtClaims(complete.accessToken);
      if (!complete.userId && typeof claims?.sub === "string") complete.userId = claims.sub;
      if (!complete.expiresAt && typeof claims?.exp === "number") complete.expiresAt = claims.exp;
    }
    return complete;
  }
  applyAuthResponse(body) {
    const b = body ?? {};
    if (typeof b.access_token !== "string") {
      throw new CommError("AUTH_FAILED", "Supabase did not return an access token", { details: body });
    }
    const user = b.user;
    const now = Math.floor(Date.now() / 1e3);
    this.setSession({
      accessToken: b.access_token,
      refreshToken: typeof b.refresh_token === "string" ? b.refresh_token : void 0,
      expiresAt: typeof b.expires_at === "number" ? b.expires_at : typeof b.expires_in === "number" ? now + b.expires_in : void 0,
      userId: typeof user?.id === "string" ? user.id : void 0
    });
    return this.getSession();
  }
  async authRequest(path, body) {
    try {
      return await this.request({ method: "POST", path, body, bearer: this.anonKey });
    } catch (err) {
      if (err instanceof CommError && (err.code === "HTTP_ERROR" || err.code === "NOT_FOUND")) {
        throw new CommError("AUTH_FAILED", err.message, { status: err.status, details: err.details });
      }
      throw err;
    }
  }
  async currentToken() {
    if (this.getAccessToken) return await this.getAccessToken() || this.anonKey;
    const session = this.session;
    if (!session) return this.anonKey;
    const expiringSoon = session.expiresAt !== void 0 && Date.now() / 1e3 >= session.expiresAt - 60;
    if (expiringSoon && session.refreshToken) {
      return (await this.refreshSession()).accessToken;
    }
    return session.accessToken;
  }
  async currentUserId() {
    if (this.getAccessToken) {
      const token = await this.getAccessToken();
      const sub = token ? decodeJwtClaims(token)?.sub : void 0;
      return typeof sub === "string" ? sub : void 0;
    }
    return this.session?.userId;
  }
  async request(req) {
    const bearer = req.bearer ?? await this.currentToken();
    const headers = {
      ...this.extraHeaders,
      apikey: this.anonKey,
      Authorization: `Bearer ${bearer}`,
      ...req.headers
    };
    if (req.body !== void 0) headers["Content-Type"] = "application/json";
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, req.timeoutMs ?? this.timeoutMs);
    const onAbort = () => controller.abort();
    if (req.signal?.aborted) controller.abort();
    else req.signal?.addEventListener("abort", onAbort, { once: true });
    let status;
    let text;
    try {
      const response = await this.fetchImpl(this.baseUrl + req.path, {
        method: req.method,
        headers,
        body: req.body !== void 0 ? JSON.stringify(req.body) : void 0,
        signal: controller.signal
      });
      status = response.status;
      text = await response.text();
    } catch (err) {
      if (timedOut) {
        throw new CommError("TIMEOUT", `Request timed out: ${req.method} ${req.path}`, { route: req.route });
      }
      if (controller.signal.aborted) {
        throw new CommError("ABORTED", "Request was aborted", { route: req.route });
      }
      throw new CommError("NETWORK_ERROR", `Network error: ${err?.message ?? String(err)}`, {
        route: req.route,
        details: err
      });
    } finally {
      clearTimeout(timer);
      req.signal?.removeEventListener("abort", onAbort);
    }
    if (text.charCodeAt(0) === 65279) text = text.slice(1);
    let body = null;
    let parsed = true;
    if (text !== "") {
      try {
        body = JSON.parse(text);
      } catch {
        parsed = false;
        body = text;
      }
    }
    if (status < 200 || status >= 300) {
      const inner = body?.statusCode;
      const notFound = status === 404 || inner === "404" || inner === 404;
      throw new CommError(
        notFound ? "NOT_FOUND" : "HTTP_ERROR",
        errorMessageFrom(body, `Request failed with HTTP ${status}`),
        { status: notFound ? 404 : status, route: req.route, details: body }
      );
    }
    if (!parsed) {
      throw new CommError("INVALID_JSON", "The response was not valid JSON", {
        status,
        route: req.route,
        details: text
      });
    }
    return body;
  }
};
function createClient(options) {
  return new CommClient(options);
}
// Annotate the CommonJS export names for ESM import in node:
0 && (module.exports = {
  CommClient,
  CommError,
  Heartbeat,
  createClient,
  isCommError,
  resolveList,
  resolveRoute,
  validateRoute
});
//# sourceMappingURL=index.cjs.map