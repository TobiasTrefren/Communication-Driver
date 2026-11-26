# JavaScript API

Works in Node.js 18+, browsers, React and Electron. Ships as ES modules and CommonJS with TypeScript
definitions. No runtime dependencies.

```js
import { createClient, CommError } from 'communication-driver';
// const { createClient, CommError } = require('communication-driver');
```

- [createClient](#createclientoptions)
- [Fetching](#fetching)
- [Signing in](#signing-in)
- [Keeping a user signed in](#keeping-a-user-signed-in)
- [Using an existing supabase-js login](#using-an-existing-supabase-js-login)
- [Errors](#errors)
- [TypeScript](#typescript)
- [Full method list](#full-method-list)

## `createClient(options)`

```js
const comm = createClient({
  url: 'https://YOUR-PROJECT.supabase.co',
  anonKey: 'YOUR-ANON-KEY',
  routes,                 // optional: route map, or { routes: {...} } as in routes.json
  timeoutMs: 15000,       // optional: per-request timeout
});
```

| Option           | Default   | Meaning                                                                           |
| ---------------- | --------- | --------------------------------------------------------------------------------- |
| `url`            | required  | Supabase project URL.                                                             |
| `anonKey`        | required  | Anon / publishable key.                                                           |
| `routes`         | none      | Routes to register immediately.                                                   |
| `timeoutMs`      | `15000`   | Requests taking longer fail with `TIMEOUT`.                                       |
| `session`        | none      | A saved session to restore (see below).                                           |
| `getAccessToken` | none      | Supply tokens from elsewhere, e.g. supabase-js (see below).                       |
| `fetch`          | global    | Custom `fetch` implementation.                                                    |
| `headers`        | none      | Extra headers for every request.                                                  |

Create **one** client and reuse it. Invalid options throw `INVALID_CONFIG` right away.

## Fetching

```js
const rows     = await comm.get('products', { category: 'hardware' });
const config   = await comm.get('appConfig');
const settings = await comm.get('userSettings');
const files    = await comm.list('userSaves');
```

`get(route, params?, options?)` resolves with parsed JSON. What you get back depends on the route type -
see [Routes](routes.md).

Per-call options:

```js
const controller = new AbortController();
const promise = comm.get('products', {}, { signal: controller.signal, timeoutMs: 3000 });
controller.abort();          // -> rejects with code ABORTED
```

## Signing in

Needed for `userJson` routes and any table whose policy targets signed-in users.

```js
const session = await comm.signIn('user@example.com', 'password');
comm.getUserId();            // the user's id, or null

await comm.signOut();
```

After `signIn`, every request is made as that user. The access token is refreshed automatically shortly
before it expires - you never call `refreshSession()` yourself unless you want to.

## Keeping a user signed in

By default the session lives in memory and is gone when the app restarts. To persist it, save it whenever
it changes and pass it back at start-up:

```js
const saved = JSON.parse(localStorage.getItem('comm-session') ?? 'null');

const comm = createClient({ url, anonKey, routes, session: saved ?? undefined });

comm.onSessionChange((session) => {
  // called on sign-in, on every token refresh, and with null on sign-out
  if (session) localStorage.setItem('comm-session', JSON.stringify(session));
  else localStorage.removeItem('comm-session');
});
```

A session contains tokens that act as the user. In Electron, store it from the **main** process and
protect it with [`safeStorage`](https://www.electronjs.org/docs/latest/api/safe-storage) rather than a
plain file.

## Using an existing supabase-js login

If your app already signs users in with `@supabase/supabase-js`, let the driver borrow that login instead
of asking for the password again:

```js
const comm = createClient({
  url, anonKey, routes,
  getAccessToken: async () => (await supabase.auth.getSession()).data.session?.access_token,
});
```

With `getAccessToken` set, supabase-js stays in charge of signing in and refreshing; the driver asks for
the current token before each request. Do not also call `comm.signIn()` in that case.

## Errors

Every failure rejects with a `CommError`:

```js
try {
  await comm.get('userSettings');
} catch (err) {
  if (err instanceof CommError) {
    err.code;      // e.g. 'NOT_AUTHENTICATED'
    err.message;   // human-readable
    err.status;    // HTTP status, when there was a response
    err.route;     // route name, when known
    err.details;   // response body or underlying error
  }
}
```

| Code                | Meaning                                                              |
| ------------------- | -------------------------------------------------------------------- |
| `ROUTE_NOT_FOUND`   | No route with that name is registered.                               |
| `MISSING_PARAM`     | A required `{placeholder}` had no value.                             |
| `INVALID_PARAM`     | A param had the wrong type, or produced an unsafe file path.         |
| `INVALID_ROUTE`     | A route definition is malformed.                                     |
| `INVALID_CONFIG`    | Bad options to `createClient` / `setSession`.                        |
| `NOT_AUTHENTICATED` | The route needs a signed-in user.                                    |
| `AUTH_FAILED`       | Sign-in or token refresh was rejected (wrong password, expired...).  |
| `NOT_FOUND`         | The table or file does not exist, or the client may not read it.     |
| `HTTP_ERROR`        | Supabase answered with another error status (see `status`).          |
| `NETWORK_ERROR`     | No response: offline, DNS, blocked...                                |
| `TIMEOUT`           | No response within `timeoutMs`.                                      |
| `ABORTED`           | You aborted the request.                                             |
| `INVALID_JSON`      | The response (e.g. a storage file) was not valid JSON.               |

`isCommError(err)` is a check that also works for errors that crossed the Electron bridge.
[Troubleshooting](troubleshooting.md) lists the usual cause of each.

## TypeScript

Types are included. Give `get` the shape you expect:

```ts
interface Product { id: number; name: string; price: number }

const products = await comm.get<Product[]>('products');
const config   = await comm.get<{ theme: string }>('appConfig');
```

Route definitions are typed too:

```ts
import type { RouteMap } from 'communication-driver';

const routes: RouteMap = {
  products: { type: 'table', table: 'products', order: 'name.asc' },
};
```

## Full method list

| Method                                          | Returns              | Notes                                              |
| ----------------------------------------------- | -------------------- | -------------------------------------------------- |
| `addRoute(name, definition)`                    | the client           | Adds or replaces a route.                          |
| `addRoutes(map)`                                | the client           |                                                    |
| `removeRoute(name)` / `hasRoute(name)` / `routeNames()` |              |                                                    |
| `get(route, params?, options?)`                 | `Promise<data>`      | Fetch a route.                                     |
| `list(route, params?, options?)`                | `Promise<file[]>`    | List a storage folder. Options: `limit`, `offset`. |
| `signIn(email, password)`                       | `Promise<Session>`   |                                                    |
| `signOut()`                                     | `Promise<void>`      |                                                    |
| `refreshSession()`                              | `Promise<Session>`   | Automatic; rarely needed.                          |
| `setSession(session \| null)` / `getSession()`  |                      | Restore / read the session.                        |
| `getUserId()`                                   | `string \| null`     |                                                    |
| `onSessionChange(listener)`                     | unsubscribe function |                                                    |
| `heartbeat(options?)`                           | `Heartbeat`          | See [Heartbeat](heartbeat.md).                     |
| `upsertRow(table, row, onConflict?, options?)`  | `Promise<void>`      | Insert-or-update one row (used by the heartbeat).  |

### Changing the source

The package source is in `js/src`. After editing it run `npm run build` (apps import `js/dist`), and
`npm test` to run the tests.
