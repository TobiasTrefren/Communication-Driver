# Routes

A **route** is a name plus a description of where the data lives. Your code only ever says
`get('name', params)`; the route says which table, bucket or function that means.

- [Adding a route](#adding-a-route)
- [Placeholders and params](#placeholders-and-params)
- [`table` - database rows](#table---database-rows)
- [`json` - a JSON file](#json---a-json-file)
- [`userJson` - a user's JSON file](#userjson---a-users-json-file)
- [`rpc` - a Postgres function](#rpc---a-postgres-function)
- [Listing files in a folder](#listing-files-in-a-folder)
- [Sharing routes between JavaScript and C++](#sharing-routes-between-javascript-and-c)

## Adding a route

There are three equivalent ways. Use whichever suits the project; they can be mixed.

**1. A shared JSON file** (recommended when both JavaScript and C++ are involved):

```json
{
  "routes": {
    "products": { "type": "table", "table": "products" }
  }
}
```

```js
import routes from './routes.json';
const comm = createClient({ url, anonKey, routes });
```

```cpp
comm.loadRoutesFile("routes.json");
```

**2. In code, as an object:**

```js
comm.addRoute('products', { type: 'table', table: 'products' });
comm.addRoutes({ a: {...}, b: {...} });
```

```cpp
comm.addRoute("products", commdriver::json{{"type", "table"}, {"table", "products"}});
```

**3. In C++, with the builder:**

```cpp
using commdriver::Route;
comm.addRoute("products", Route::table("products").select("id,name").filter("category", "eq.{category?}").order("name.asc"));
comm.addRoute("appConfig", Route::jsonFile("config", "app/config.json").isPublic());
comm.addRoute("userSettings", Route::userJson("user-data", "{userId}/settings.json"));
```

Adding a route with a name that already exists replaces it. A malformed route fails immediately with
`INVALID_ROUTE` when you add it, not later when you fetch it.

## Placeholders and params

Anything in `{braces}` is filled in from the params you pass to `get()`:

```json
"userSave": { "type": "userJson", "bucket": "user-data", "path": "{userId}/saves/{slot}.json" }
```

```js
await comm.get('userSave', { slot: 'slot1' });
```

| Syntax     | Meaning                                                                                       |
| ---------- | --------------------------------------------------------------------------------------------- |
| `{name}`   | Required. Missing -> `MISSING_PARAM` error (before any request is made).                      |
| `{name?}`  | Optional. Missing -> the whole filter / option it appears in is left out.                     |
| `{userId}` | Filled automatically with the signed-in user's id. You can still pass `userId` to override it. |

Param values must be strings, numbers or booleans (`rpc` arguments may also be arrays and objects).
Values are URL-encoded for you. In storage paths, a value that would climb out of its folder (`..`) is
rejected with `INVALID_PARAM`.

## `table` - database rows

```json
"products": {
  "type": "table",
  "table": "products",
  "select": "id,name,price",
  "filters": { "category": "eq.{category?}", "price": ["gte.{min?}", "lte.{max?}"] },
  "order": "name.asc",
  "limit": 50
}
```

| Option    | Required | Meaning                                                                                 |
| --------- | -------- | --------------------------------------------------------------------------------------- |
| `table`   | yes      | Table or view name.                                                                     |
| `select`  | no       | Columns to return. Default `*`. Supports PostgREST embedding, e.g. `id,author(name)`.   |
| `filters` | no       | Column -> filter expression (see below). An array applies several filters to one column. |
| `order`   | no       | `column.asc` / `column.desc`; several separated by commas.                              |
| `limit`   | no       | Maximum rows. May be a placeholder: `"{limit?}"`.                                       |
| `offset`  | no       | Rows to skip (paging).                                                                  |
| `single`  | no       | `true`: return the first row as an object, or `null` if there is none.                  |
| `pick`    | no       | Return only this column's value (per row, or for the single row).                       |
| `schema`  | no       | Postgres schema when not `public`.                                                      |

**Returns:** an array of row objects, or one object / `null` with `single`.

### Filter expressions

Filters use [PostgREST operator syntax](https://docs.postgrest.org/en/stable/references/api/tables_views.html#operators):
`operator.value`.

| Expression            | Meaning                 |
| --------------------- | ----------------------- |
| `eq.{id}`             | equals                  |
| `neq.archived`        | not equal               |
| `gt.5` `gte.5` `lt.5` `lte.5` | comparisons     |
| `like.*phone*`        | pattern (`*` = any)     |
| `ilike.*phone*`       | case-insensitive pattern |
| `in.(a,b,c)`          | one of                  |
| `is.null`             | is null                 |

A bare number or boolean is shorthand for `eq`: `"filters": { "active": true }`.

## `json` - a JSON file

```json
"appConfig": { "type": "json", "bucket": "config", "path": "app/config.json", "public": true }
```

| Option   | Required | Meaning                                                                          |
| -------- | -------- | -------------------------------------------------------------------------------- |
| `bucket` | yes      | Storage bucket.                                                                  |
| `path`   | yes      | Path inside the bucket. May contain placeholders.                                |
| `public` | no       | `true` for public buckets (uses the public, CDN-cached URL). Omit for private buckets. |

**Returns:** the parsed JSON, whatever its shape. A file that is not valid JSON fails with `INVALID_JSON`;
a missing file (or one the client may not read) fails with `NOT_FOUND`.

## `userJson` - a user's JSON file

```json
"userSettings": { "type": "userJson", "bucket": "user-data", "path": "{userId}/settings.json" }
```

Same options as `json` (without `public`). The difference: a `userJson` route **requires a user**. If
nobody is signed in and no `userId` param is passed, `get()` fails with `NOT_AUTHENTICATED` without making
a request.

The path can be any location: `{userId}/profiles/{profile}/keys.json`, `{userId}/{year}/{month}.json`...
See [Supabase setup](supabase-setup.md#3-user-json-files-userjson-routes) for the matching security policy.

## `rpc` - a Postgres function

```json
"addNumbers": { "type": "rpc", "function": "add_numbers", "args": { "a": "{a}", "b": "{b}", "tags": "{tags?}" } }
```

| Option     | Required | Meaning                                         |
| ---------- | -------- | ----------------------------------------------- |
| `function` | yes      | Function name.                                  |
| `args`     | no       | Argument name -> value.                         |
| `schema`   | no       | Postgres schema when not `public`.              |

An argument that is exactly one placeholder (`"{a}"`) keeps the param's type, so numbers stay numbers and
arrays stay arrays. A placeholder inside longer text (`"user-{id}"`) produces a string.

**Returns:** whatever the function returns.

## Listing files in a folder

Point a storage route at a **folder** and use `list` instead of `get`:

```json
"userSaves": { "type": "userJson", "bucket": "user-data", "path": "{userId}/saves" }
```

```js
const files = await comm.list('userSaves');             // [{ name: 'slot1.json', ... }, ...]
const first = await comm.get('userSave', { slot: files[0].name.replace('.json', '') });
```

```cpp
commdriver::json files = comm.list("userSaves");
```

`list` returns up to 100 entries by default; pass `{ limit, offset }` (JS) or `limit, offset` arguments
(C++) to page. Sub-folders appear as entries whose `id` is `null`.

## Sharing routes between JavaScript and C++

Keep one `routes.json` and load it on both sides. Tips:

- Ship the file next to the C++ executable and load it with `loadRoutesFile`, or embed it as a string and
  call `comm.addRoutes(commdriver::json::parse(text))`.
- Each program only needs the routes it uses; extra routes cost nothing.
- Route definitions are not secrets - they only name things the anon key could already ask for. Security
  comes from RLS policies.
- [routes.example.json](../routes.example.json) shows one of every kind.
