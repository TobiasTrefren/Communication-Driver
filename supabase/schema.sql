-- CommunicationDriver - Supabase setup
--
-- Paste into the Supabase SQL editor (Dashboard -> SQL Editor) and run.
-- Every section is independent: run only the ones you need, and rename the
-- example tables/buckets to match your project. Safe to run more than once.

-- ---------------------------------------------------------------------------
-- 1. Heartbeat table (only needed if you use the heartbeat's presence ping)
-- ---------------------------------------------------------------------------
-- One row per running client. The driver upserts {client_id, status, payload}
-- every tick; the trigger stamps last_seen with the *server* clock.

create table if not exists public.client_heartbeats (
  client_id text primary key,
  user_id   uuid default auth.uid(),
  status    text not null default 'online',
  payload   jsonb not null default '{}'::jsonb,
  last_seen timestamptz not null default now()
);

create or replace function public.touch_client_heartbeat()
returns trigger
language plpgsql
as $$
begin
  new.last_seen := now();
  return new;
end;
$$;

drop trigger if exists client_heartbeats_touch on public.client_heartbeats;
create trigger client_heartbeats_touch
  before insert or update on public.client_heartbeats
  for each row execute function public.touch_client_heartbeat();

alter table public.client_heartbeats enable row level security;

-- Option A (recommended): clients sign in; each user manages only their own rows.
drop policy if exists "heartbeats: own rows" on public.client_heartbeats;
create policy "heartbeats: own rows"
  on public.client_heartbeats
  for all
  to authenticated
  using (user_id = (select auth.uid()))
  with check (user_id = (select auth.uid()));

-- Option B: clients that never sign in (anon key only). Anyone holding the
-- anon key can then write and read heartbeat rows, so treat the data as
-- untrusted. Uncomment to enable.
--
-- drop policy if exists "heartbeats: anonymous clients" on public.client_heartbeats;
-- create policy "heartbeats: anonymous clients"
--   on public.client_heartbeats
--   for all
--   to anon
--   using (true)
--   with check (true);

-- Who is online right now? (anything seen in the last 30 seconds)
--   select * from public.client_heartbeats
--   where status = 'online' and last_seen > now() - interval '30 seconds';

-- ---------------------------------------------------------------------------
-- 2. Example database tables (for "table" routes)
-- ---------------------------------------------------------------------------
-- Row Level Security decides what each client may read. A table with RLS
-- enabled and no policy returns an empty array, not an error.

create table if not exists public.products (
  id       bigint generated always as identity primary key,
  name     text not null,
  category text not null,
  price    numeric not null default 0
);
alter table public.products enable row level security;

drop policy if exists "products: public read" on public.products;
create policy "products: public read"
  on public.products for select
  to anon, authenticated
  using (true);

-- Commands a C++ program polls through the heartbeat.
create table if not exists public.commands (
  id         bigint generated always as identity primary key,
  device_id  text not null,
  action     text not null,
  created_at timestamptz not null default now()
);
alter table public.commands enable row level security;

drop policy if exists "commands: signed-in read" on public.commands;
create policy "commands: signed-in read"
  on public.commands for select
  to authenticated
  using (true);

-- JSON documents stored in a jsonb column (read with "single" + "pick").
create table if not exists public.documents (
  slug    text primary key,
  content jsonb not null
);
alter table public.documents enable row level security;

drop policy if exists "documents: public read" on public.documents;
create policy "documents: public read"
  on public.documents for select
  to anon, authenticated
  using (true);

-- ---------------------------------------------------------------------------
-- 3. Storage buckets (for "json" and "userJson" routes)
-- ---------------------------------------------------------------------------
-- config    : public bucket, e.g. config/app/config.json
-- user-data : private bucket, one folder per user: user-data/<user id>/settings.json

insert into storage.buckets (id, name, public)
values ('config', 'config', true), ('user-data', 'user-data', false)
on conflict (id) do nothing;

-- Users may read (and list) only the files inside the folder named after their user id.
drop policy if exists "user-data: read own files" on storage.objects;
create policy "user-data: read own files"
  on storage.objects for select
  to authenticated
  using (
    bucket_id = 'user-data'
    and (storage.foldername(name))[1] = (select auth.uid())::text
  );

-- If your app (not this driver) also uploads the user's files from the client:
-- drop policy if exists "user-data: write own files" on storage.objects;
-- create policy "user-data: write own files"
--   on storage.objects for insert
--   to authenticated
--   with check (
--     bucket_id = 'user-data'
--     and (storage.foldername(name))[1] = (select auth.uid())::text
--   );
