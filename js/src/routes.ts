import { CommError } from './errors';

/** A value that can be substituted into a `{placeholder}`. */
export type ParamValue = string | number | boolean;
/** Parameters passed to `get()` / `list()`. rpc routes may also receive objects and arrays. */
export type Params = Record<string, unknown>;

/** A PostgREST filter expression such as `"eq.{id}"`, or a plain number/boolean (treated as `eq`). */
export type FilterValue = string | number | boolean | Array<string | number | boolean>;

/** Rows from a database table or view (PostgREST). */
export interface TableRoute {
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
export interface JsonRoute {
  type: 'json';
  bucket: string;
  path: string;
  /** Set for public buckets: uses the public (CDN cached) URL. */
  public?: boolean;
}

/** A JSON file that belongs to the signed-in user. `{userId}` is filled in automatically. */
export interface UserJsonRoute {
  type: 'userJson';
  bucket: string;
  path: string;
}

/** A Postgres function exposed through PostgREST. */
export interface RpcRoute {
  type: 'rpc';
  function: string;
  schema?: string;
  args?: Record<string, unknown>;
}

export type RouteDefinition = TableRoute | JsonRoute | UserJsonRoute | RpcRoute;
export type RouteMap = Record<string, RouteDefinition>;

export interface ResolvedRequest {
  method: 'GET' | 'POST';
  /** Path and query, relative to the Supabase project URL. */
  path: string;
  headers: Record<string, string>;
  body?: unknown;
  single?: boolean;
  pick?: string;
}

export interface ResolveContext {
  /** Id of the signed-in user, if any. */
  userId?: string;
}

const ROUTE_TYPES = ['table', 'json', 'userJson', 'rpc'];

function requireString(name: string, def: Record<string, unknown>, field: string): void {
  if (typeof def[field] !== 'string' || def[field] === '') {
    throw new CommError('INVALID_ROUTE', `Route "${name}" needs a non-empty string "${field}"`, {
      route: name,
    });
  }
}

/** Throws INVALID_ROUTE when a definition is malformed. */
export function validateRoute(name: string, def: unknown): asserts def is RouteDefinition {
  if (typeof name !== 'string' || name === '') {
    throw new CommError('INVALID_ROUTE', 'Route name must be a non-empty string');
  }
  if (typeof def !== 'object' || def === null || Array.isArray(def)) {
    throw new CommError('INVALID_ROUTE', `Route "${name}" must be an object`, { route: name });
  }
  const d = def as Record<string, unknown>;
  if (typeof d.type !== 'string' || !ROUTE_TYPES.includes(d.type)) {
    throw new CommError(
      'INVALID_ROUTE',
      `Route "${name}" has unknown type "${String(d.type)}" (expected one of: ${ROUTE_TYPES.join(', ')})`,
      { route: name },
    );
  }
  if (d.type === 'table') {
    requireString(name, d, 'table');
  } else if (d.type === 'rpc') {
    requireString(name, d, 'function');
  } else {
    requireString(name, d, 'bucket');
    if (typeof d.path !== 'string') {
      throw new CommError('INVALID_ROUTE', `Route "${name}" needs a string "path"`, { route: name });
    }
  }
}

/** Accepts either `{ routes: {...} }` (the shared routes.json shape) or the bare map. */
export function normalizeRouteMap(input: unknown): RouteMap {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw new CommError('INVALID_ROUTE', 'Routes must be an object of name -> definition');
  }
  const obj = input as Record<string, unknown>;
  const inner = obj.routes;
  if (typeof inner === 'object' && inner !== null && !Array.isArray(inner) && !('type' in obj)) {
    return inner as RouteMap;
  }
  return obj as RouteMap;
}

const PLACEHOLDER = /\{(\w+)(\?)?\}/g;
const EXACT_PLACEHOLDER = /^\{(\w+)(\?)?\}$/;

/**
 * Replaces `{name}` placeholders. Returns `undefined` when an optional
 * placeholder (`{name?}`) has no value, meaning "drop this piece".
 */
function substitute(template: string, params: Params, route: string): string | undefined {
  let dropped = false;
  const out = template.replace(PLACEHOLDER, (_match, key: string, optional?: string) => {
    const value = params[key];
    if (value === undefined || value === null) {
      if (optional) {
        dropped = true;
        return '';
      }
      throw new CommError('MISSING_PARAM', `Route "${route}" needs the param "${key}"`, { route });
    }
    if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') {
      throw new CommError(
        'INVALID_PARAM',
        `Param "${key}" for route "${route}" must be a string, number or boolean`,
        { route },
      );
    }
    return String(value);
  });
  return dropped ? undefined : out;
}

function storageSegments(template: string, params: Params, route: string): string[] {
  const raw = substitute(template, params, route);
  if (raw === undefined) {
    throw new CommError(
      'INVALID_ROUTE',
      `Route "${route}": optional placeholders are not allowed in storage paths`,
      { route },
    );
  }
  const segments = raw.split('/').filter((s) => s !== '');
  for (const segment of segments) {
    if (segment === '.' || segment === '..' || segment.includes('\\')) {
      throw new CommError('INVALID_PARAM', `Route "${route}" resolved to an unsafe path`, { route });
    }
  }
  return segments;
}

function withUser(def: RouteDefinition, params: Params, ctx: ResolveContext, route: string): Params {
  const merged: Params = { ...params };
  if (merged.userId === undefined || merged.userId === null) {
    if (ctx.userId) merged.userId = ctx.userId;
    else delete merged.userId;
  }
  if (def.type === 'userJson' && merged.userId === undefined) {
    throw new CommError(
      'NOT_AUTHENTICATED',
      `Route "${route}" reads a user file: sign in first or pass a "userId" param`,
      { route },
    );
  }
  return merged;
}

function profileHeader(schema: string | undefined, method: 'GET' | 'POST'): Record<string, string> {
  if (!schema) return {};
  return method === 'GET' ? { 'Accept-Profile': schema } : { 'Content-Profile': schema };
}

/** Turns a route + params into the HTTP request that fetches it. */
export function resolveRoute(
  name: string,
  def: RouteDefinition,
  params: Params = {},
  ctx: ResolveContext = {},
): ResolvedRequest {
  const p = withUser(def, params, ctx, name);

  if (def.type === 'table') {
    const query: string[] = [];
    const add = (key: string, value: string) =>
      query.push(`${encodeURIComponent(key)}=${encodeURIComponent(value)}`);

    add('select', def.select ?? '*');
    for (const [column, filter] of Object.entries(def.filters ?? {})) {
      for (const item of Array.isArray(filter) ? filter : [filter]) {
        if (typeof item === 'string') {
          const value = substitute(item, p, name);
          if (value !== undefined) add(column, value);
        } else {
          add(column, `eq.${item}`);
        }
      }
    }
    if (def.order !== undefined) {
      const order = substitute(def.order, p, name);
      if (order !== undefined) add('order', order);
    }
    let limit = def.limit !== undefined ? substitute(String(def.limit), p, name) : undefined;
    if (def.single) limit = '1';
    if (limit !== undefined) add('limit', limit);
    if (def.offset !== undefined) {
      const offset = substitute(String(def.offset), p, name);
      if (offset !== undefined) add('offset', offset);
    }
    return {
      method: 'GET',
      path: `/rest/v1/${encodeURIComponent(def.table)}?${query.join('&')}`,
      headers: profileHeader(def.schema, 'GET'),
      single: def.single,
      pick: def.pick,
    };
  }

  if (def.type === 'rpc') {
    const body: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(def.args ?? {})) {
      if (typeof value !== 'string') {
        body[key] = value;
        continue;
      }
      const exact = EXACT_PLACEHOLDER.exec(value);
      if (exact) {
        // "{name}" on its own keeps the param's JSON type (number, array, object...).
        const paramValue = p[exact[1]!];
        if (paramValue === undefined || paramValue === null) {
          if (exact[2]) continue;
          throw new CommError('MISSING_PARAM', `Route "${name}" needs the param "${exact[1]}"`, {
            route: name,
          });
        }
        body[key] = paramValue;
      } else {
        const text = substitute(value, p, name);
        if (text !== undefined) body[key] = text;
      }
    }
    return {
      method: 'POST',
      path: `/rest/v1/rpc/${encodeURIComponent(def.function)}`,
      headers: profileHeader(def.schema, 'POST'),
      body,
    };
  }

  const segments = storageSegments(def.path, p, name);
  if (segments.length === 0) {
    throw new CommError('INVALID_ROUTE', `Route "${name}" has an empty path`, { route: name });
  }
  const visibility = def.type === 'json' && def.public ? 'public/' : '';
  return {
    method: 'GET',
    path: `/storage/v1/object/${visibility}${encodeURIComponent(def.bucket)}/${segments
      .map(encodeURIComponent)
      .join('/')}`,
    headers: {},
  };
}

export interface ListOptions {
  limit?: number;
  offset?: number;
}

/** Builds the Storage "list" request for a storage route whose path is a folder. */
export function resolveList(
  name: string,
  def: RouteDefinition,
  params: Params = {},
  ctx: ResolveContext = {},
  options: ListOptions = {},
): ResolvedRequest {
  if (def.type !== 'json' && def.type !== 'userJson') {
    throw new CommError('INVALID_ROUTE', `Route "${name}" is not a storage route, so it cannot be listed`, {
      route: name,
    });
  }
  const p = withUser(def, params, ctx, name);
  const segments = storageSegments(def.path, p, name);
  return {
    method: 'POST',
    path: `/storage/v1/object/list/${encodeURIComponent(def.bucket)}`,
    headers: {},
    body: {
      prefix: segments.join('/'),
      limit: options.limit ?? 100,
      offset: options.offset ?? 0,
      sortBy: { column: 'name', order: 'asc' },
    },
  };
}
