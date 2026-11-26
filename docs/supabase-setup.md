# Supabase setup

The driver only *reads* what Supabase lets a client read. This page covers what to configure in Supabase so
each route type works, and how to keep it secure.

Everything below is available as one script: [supabase/schema.sql](../supabase/schema.sql). Paste it into
Dashboard -> SQL Editor. Each section is independent, so delete the parts you do not need and rename the
example tables and buckets.

## Keys

| Key              | Where it goes                         |
| ---------------- | ------------------------------------- |
| anon/publishable | In your apps. It is meant to be public. |
| service_role/secret | **Only** on servers you control. Never in an Electron app, website or C++ binary. |

Because the anon key is public, **Row Level Security (RLS) is your actual security**. Assume anyone can
call your project with the anon key and write policies accordingly.

## 1. Database tables (`table` routes)

A `table` route reads through Supabase's REST API, as the `anon` role (not signed in) or the
`authenticated` role (after `signIn`).

For every table you expose:

```sql
alter table public.products enable row level security;

-- Anyone may read:
create policy "products: public read" on public.products
  for select to anon, authenticated using (true);

-- Or: only signed-in users, only their own rows:
create policy "orders: own rows" on public.orders
  for select to authenticated using (user_id = (select auth.uid()));
```

Good to know:

- RLS enabled with **no policy** returns an **empty array**, not an error. If a route returns `[]`
  unexpectedly, check policies first.
- Views work the same way as tables: `{ "type": "table", "table": "my_view" }`.
- Tables outside the `public` schema need `"schema": "name"` in the route, and that schema must be listed
  under Dashboard -> Project Settings -> API -> *Exposed schemas*.

## 2. JSON files (`json` routes)

JSON files live in Supabase Storage buckets.

**Public bucket** - for files everyone may read (app config, catalogs):

1. Dashboard -> Storage -> New bucket -> tick *Public bucket* (or see `schema.sql`).
2. Upload e.g. `app/config.json`.
3. Route: `{ "type": "json", "bucket": "config", "path": "app/config.json", "public": true }`

Public files are served through a CDN and can be cached for a while after you replace them. For data that
must be fresh on every tick, prefer a private bucket or a database table.

**Private bucket** - leave `"public"` out of the route. The request is then authorised by a `select` policy
on `storage.objects`, exactly like user files below.

**JSON stored in the database instead** - a `jsonb` column works too, and is often simpler to edit:

```json
{ "type": "table", "table": "documents", "filters": { "slug": "eq.{slug}" }, "single": true, "pick": "content" }
```

`comm.get('document', { slug: 'welcome' })` then returns just the JSON document.

## 3. User JSON files (`userJson` routes)

The convention: a private bucket with **one folder per user, named after the user's id**:

```
user-data/
  3f1c...e9/            <- the user's id (auth.uid())
    settings.json
    saves/slot1.json
```

One policy makes each user able to read only their own folder:

```sql
create policy "user-data: read own files" on storage.objects
  for select to authenticated
  using (
    bucket_id = 'user-data'
    and (storage.foldername(name))[1] = (select auth.uid())::text
  );
```

Routes then use `{userId}`, which the driver fills in from the signed-in session:

```json
"userSettings": { "type": "userJson", "bucket": "user-data", "path": "{userId}/settings.json" },
"userSave":     { "type": "userJson", "bucket": "user-data", "path": "{userId}/saves/{slot}.json" }
```

The same `select` policy also governs `comm.list(...)` (listing the files in a folder).

> A request for a file the user may not read comes back as `NOT_FOUND`, the same as a file that does not
> exist. Supabase does this deliberately so file names cannot be probed.

## 4. Users (sign-in)

`comm.signIn(email, password)` uses Supabase Auth's email + password login. Create users under
Dashboard -> Authentication, or through your website's sign-up flow. If *Confirm email* is on, a user must
confirm before they can sign in.

Already using `supabase-js` for login in your website or app? Do not sign in twice - hand its token to the
driver instead; see [JavaScript API -> Using an existing supabase-js login](javascript.md#using-an-existing-supabase-js-login).

## 5. Heartbeat table (optional)

Only needed if you turn on the heartbeat's **presence** ping (see [Heartbeat](heartbeat.md)). The table has
one row per running client:

| Column      | Meaning                                                        |
| ----------- | -------------------------------------------------------------- |
| `client_id` | Primary key - the id you give the client                       |
| `user_id`   | Filled automatically with the signed-in user                   |
| `status`    | `online` while running, `offline` after `stop()`               |
| `payload`   | Any JSON you attach (version, state...)                        |
| `last_seen` | Set by a trigger from the **server** clock on every ping       |

`schema.sql` creates the table, the trigger and a policy letting each signed-in user manage their own
rows. It also contains a commented-out policy for clients that never sign in - read the warning there
before enabling it.

**Is a client online?** Do not rely on `status` alone: a program that crashes or loses power never sends
`offline`. Combine it with `last_seen`:

```sql
select * from public.client_heartbeats
where status = 'online'
  and last_seen > now() - interval '30 seconds';   -- about 3-6x your heartbeat interval
```

## Checklist

- [ ] Project URL and anon key copied
- [ ] RLS enabled on every exposed table, with a `select` policy for the right role
- [ ] Buckets created; private buckets have a `select` policy on `storage.objects`
- [ ] User files stored under `<user id>/...`
- [ ] `client_heartbeats` table created (if using presence)
- [ ] `service_role` key is not in any client code
