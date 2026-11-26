-- Homey clone: household accounts backed by real Supabase Auth.
--
-- Model: each "household" (familia) IS a Supabase Auth user under the
-- hood, identified by a synthetic email. The person who creates a family
-- signs up once (their name/email/password), which creates that auth
-- user; the household's shared name + family password become that same
-- auth user's credentials, mapped through a synthetic email so every
-- family member who knows the household name + family password can sign
-- in as that same household. households.id == auth.users.id, so Row
-- Level Security can key everything off auth.uid() directly.

create table if not exists households (
  id uuid primary key references auth.users (id) on delete cascade,
  name text unique not null,
  auth_email text unique not null,
  owner_name text not null,
  owner_email text not null,
  created_at timestamptz not null default now()
);

alter table households enable row level security;

-- A household can read/update only its own row.
create policy "households_select_own" on households
  for select using (id = auth.uid());

create policy "households_update_own" on households
  for update using (id = auth.uid());

-- Inserts happen right after supabase.auth.signUp(), when auth.uid()
-- already matches the freshly created user.
create policy "households_insert_own" on households
  for insert with check (id = auth.uid());

-- Looks up a household's synthetic login email from its public name, so
-- the client can resolve "Nombre del hogar" -> email before calling
-- supabase.auth.signInWithPassword(). Deliberately the only thing this
-- exposes about a household that hasn't logged in yet.
create or replace function household_email_for_login(p_name text)
returns text
language sql
security definer
set search_path = public
as $$
  select auth_email from households where lower(name) = lower(p_name) limit 1;
$$;

revoke all on function household_email_for_login(text) from public;
grant execute on function household_email_for_login(text) to anon, authenticated;

-- Lets the sign-up screen say "ese nombre de hogar ya existe" without
-- being able to read anything else about other households.
create or replace function household_name_taken(p_name text)
returns boolean
language sql
security definer
set search_path = public
as $$
  select exists(select 1 from households where lower(name) = lower(p_name));
$$;

revoke all on function household_name_taken(text) from public;
grant execute on function household_name_taken(text) to anon, authenticated;

-- Everything else the app stores (jobs, responsibilities, wallets, chat)
-- should get a `household_id uuid references households(id)` column and
-- a policy shaped like:
--
--   create policy "own_household_only" on <table>
--     for all using (household_id = auth.uid())
--     with check (household_id = auth.uid());

-- Base table grants. RLS policies above control WHICH rows are visible;
-- Postgres also requires these role-level grants before RLS is even
-- consulted.
grant select, insert, update on households to authenticated;
grant select on households to anon;

-- Per-member profiles (name/role/password) for a household. The household
-- itself is the real Supabase Auth user; individual members are app-level
-- sub-profiles gated by this table so every device signed in as the same
-- household sees the same member list (previously kept in localStorage,
-- which meant members never left the browser that created them).
create table if not exists household_members (
  id uuid primary key default gen_random_uuid(),
  household_id uuid not null references households (id) on delete cascade,
  name text not null,
  role text not null check (role in ('Padre', 'Adolescente', 'Niño')),
  password_hash text not null,
  created_at timestamptz not null default now()
);

alter table household_members enable row level security;

create policy "household_members_all_own" on household_members
  for all using (household_id = auth.uid())
  with check (household_id = auth.uid());

grant select, insert, update, delete on household_members to authenticated;
