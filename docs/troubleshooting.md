# Troubleshooting

Find the symptom, check the cause. Error codes are the same in JavaScript (`err.code`) and C++
(`e.codeName()`).

## First: see what is actually happening

- **Print the whole error**, not just the message - the code and HTTP status say most of it.
  JavaScript: `console.error(err.code, err.status, err.message, err.details)`.
  C++: `e.codeName()`, `e.status()`, `e.what()`, `e.body()`.
- **Try the same route against the mock server** (`node tools/mock-supabase.mjs 54321`). If it works
  there, the driver and your route are fine and the difference is in the Supabase project (usually a
  policy).
- **Look at the request the route produces** (JavaScript):

  ```js
  import { resolveRoute } from 'communication-driver';
  console.log(resolveRoute('products', routes.routes.products, { category: 'hardware' }));
  // { method: 'GET', path: '/rest/v1/products?select=*&category=eq.hardware', ... }
  ```

- Supabase Dashboard -> Logs shows each request as the server saw it.

## I get an empty array, but the table has rows

Almost always **Row Level Security**: RLS is enabled and no `select` policy matches the caller, so
Supabase returns `[]` instead of an error.

- Not signed in -> the caller is the `anon` role. Does a policy include `anon`?
- Signed in -> the caller is `authenticated`. Does the policy's condition (e.g. `user_id = auth.uid()`)
  match these rows?
- Otherwise check the route's filters: a filter that matches nothing also gives `[]`.

## By error code

### `NOT_FOUND`

| Route type          | Cause                                                                                         |
| ------------------- | --------------------------------------------------------------------------------------------- |
| `table`             | Table name misspelled; table not in the `public` schema (add `"schema"` and expose it); table created moments ago and the API cache has not caught up. |
| `json` / `userJson` | Wrong bucket or path (case-sensitive); **or the client is not allowed to read it** - Storage answers "not found" for both. Check the `storage.objects` policy, and that the file sits under `<user id>/...`. |
| `json` with `public: true` | The bucket is not actually public. Remove `"public"` or make the bucket public.        |
| `rpc`               | Function name or argument names do not match.                                                 |

### `NOT_AUTHENTICATED`

A `userJson` route was fetched with nobody signed in. Call `signIn` first (or restore a saved session).
In React, hold the fetch back with `useRoute(..., { enabled: signedIn })`.

### `AUTH_FAILED`

- Wrong email or password.
- The user has not confirmed their email (Dashboard -> Authentication -> Providers -> Email -> *Confirm email*).
- Email sign-in is disabled for the project.
- During automatic refresh: the saved session is too old or was revoked. Sign in again.

### `HTTP_ERROR`

| `status` | Usual cause                                                                                      |
| -------- | ------------------------------------------------------------------------------------------------ |
| 400      | A filter/order/select the API cannot parse. Check the expression: `eq.5`, not `=5`. The message names the problem. |
| 401      | Wrong or missing anon key; or an access token that is no longer valid.                           |
| 403      | The role may not do this (e.g. presence ping without an insert/update policy).                   |
| 406      | Rare with this driver; indicates a response-shape mismatch on the Supabase side.                 |
| 409      | Upsert conflict - the `onConflict` column is not unique / not the primary key.                   |
| 429      | Rate limited. Raise the heartbeat interval.                                                      |
| 5xx      | Supabase-side problem or paused project (free projects pause after inactivity).                  |

### `NETWORK_ERROR`

- Offline, DNS failure, firewall or proxy blocking `*.supabase.co`.
- Wrong project URL (typo, `http` instead of `https`).
- The project is paused or deleted.
- **Browser only:** shows up for CORS failures too - check the browser console.
- **C++ / Windows:** the message includes a WinHTTP code. `12007` = name not resolved, `12029` = cannot
  connect, `12175` = TLS/certificate problem (often a wrong system clock or an intercepting proxy).

### `TIMEOUT`

No complete response within the timeout (15 s by default). Slow connection, or a query that is too heavy:
add filters, a `limit`, or an index. Raise `timeoutMs` only if the request is legitimately slow.

### `INVALID_JSON`

The server answered successfully but the body is not JSON - typically a storage file that is not valid
JSON (trailing comma, comments, wrong file uploaded, or an HTML error page from a proxy). `details`
(JS) / `body()` (C++) holds the raw text.

### `ROUTE_NOT_FOUND`

The name passed to `get` is not registered: typo, routes file not loaded, or - in an Electron renderer -
the route is not in `allowedRoutes`.

### `MISSING_PARAM` / `INVALID_PARAM`

- A `{placeholder}` in the route has no matching param. Make it optional with `{name?}` if it should be.
- `{userId}` is only filled in automatically when a user is signed in.
- Params must be strings, numbers or booleans. A storage path containing `..` is refused.

### `INVALID_ROUTE` / `INVALID_CONFIG`

Raised when adding a route or creating the client. The message names the missing or wrong field.

## Heartbeat

| Symptom                                           | Cause / fix                                                                |
| ------------------------------------------------- | -------------------------------------------------------------------------- |
| Callback runs once, then never again              | Working as designed: it only runs when the data changes. Pass `onlyOnChange = false` to be called every tick. |
| Callback runs every tick though nothing changed   | The result is not stable - add an `order` to the route, or exclude a column that changes on its own (e.g. a timestamp) with `select`. |
| Nothing happens at all                            | `start()` not called; or errors are occurring silently - set `onError`.    |
| C++ with deferred callbacks: nothing arrives      | `dispatchPending()` is not being called from your loop.                    |
| Presence row never appears                        | Table missing or no write policy - see `onError`. With the default policy the client must be signed in. |
| Row stays `online` after the program ended        | It crashed / was killed, so no `offline` ping. Use `last_seen` to judge liveness. |
| Node process does not exit                        | A heartbeat is still running. `await heartbeat.stop()`.                    |
| C++ `stop()` takes up to ~3 s                     | Presence is on and the network is down, so the final ping waits for its limit. `setAnnounceStop(false)` avoids it. |

## JavaScript / React / Electron

| Symptom                                                    | Cause / fix                                                      |
| ---------------------------------------------------------- | ---------------------------------------------------------------- |
| `Cannot find module 'communication-driver'`                | Not installed, or `js/dist` missing - run `npm run build` in `js/`, then `npm pack` and install the `.tgz`. |
| React: *Invalid hook call*                                 | Two copies of React, typically from installing the `js` folder directly (symlink). Install the packed `.tgz` instead. |
| `useRoute` / `useComm` throws about `<CommProvider>`       | The component is not inside a `<CommProvider client={...}>`.     |
| Electron preload: *module not found* for the preload entry | Sandboxed preloads cannot `require` packages - see [Electron -> Sandboxed preloads](electron.md#sandboxed-preloads). |
| `window.comm` is `undefined`                               | Preload did not run (wrong `preload` path) or it threw - check the window's dev-tools console. |
| Renderer: `err instanceof CommError` is false              | Errors are rebuilt across IPC. Check `err.code`.                 |
| TypeScript cannot find `communication-driver/react` types  | Set `"moduleResolution"` to `"bundler"`, `"node16"` or `"nodenext"` in `tsconfig.json`. |
| Changes to `js/src` have no effect                         | Apps import `js/dist`. Run `npm run build` (and reinstall the `.tgz` if you installed it that way). |

## C++

| Symptom                                             | Cause / fix                                                              |
| --------------------------------------------------- | ------------------------------------------------------------------------ |
| `cannot open include file 'nlohmann/json.hpp'`      | Add `cpp/third_party` to the include directories.                        |
| Errors about `std::optional`, `inline` variables... | The compiler is not in C++17 mode (`/std:c++17`, `-std=c++17`).          |
| Unresolved external `WinHttp...` (MinGW)            | Link `-lwinhttp`.                                                        |
| `min` / `max` or other macro clashes                | `<windows.h>` is being included; include `commdriver.hpp` from one `.cpp` file only. |
| Crash/garbage in a watch callback                   | The callback captured (by reference) something that no longer exists. Call `stop()` before destroying what callbacks use. |
| Program hangs at exit                               | A callback is blocked (e.g. waiting on a mutex the main thread holds while it calls `stop()`). Do not hold locks your callbacks need while stopping. |
| `curl/curl.h` not found (Linux/macOS)               | Install libcurl's development package (`libcurl4-openssl-dev`, `libcurl-devel`...). |

## Security checklist

- The anon key is public; **policies** are the protection. Review them as if anyone could call your API.
- The `service_role` key must not appear in any app, repository, or C++ binary.
- Session tokens (`getSession()` / `Session`) act as the user. Store them in protected storage
  (Electron `safeStorage`, Windows DPAPI/Credential Manager), never in plain files or logs.
- In Electron, set `allowedRoutes` and keep `contextIsolation` on.
- Do not embed a real user's password in a distributed program. For unattended devices, create a
  dedicated low-privilege user per device, with policies limited to what that device needs.
