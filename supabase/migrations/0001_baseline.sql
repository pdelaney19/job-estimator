-- Job Estimator — database change 0001: the baseline (everything that was in schema.sql)
-- Database changes now live in supabase/migrations, numbered in the order they run.
-- Run each new file once, in order: Supabase → SQL Editor → New query → paste → Run.
-- Every file is safe to run more than once, and records itself in public.schema_migrations
-- so you can check what has been run:  select * from public.schema_migrations order by version;

create table if not exists public.schema_migrations (
  version    text primary key,
  applied_at timestamptz not null default now()
);
alter table public.schema_migrations enable row level security;
revoke all on public.schema_migrations from anon, authenticated;
--
-- One company account: the owner's data is shared with team members the owner (or an admin) approves.
-- People sign up on the app's sign-in page, then wait as "pending" until approved with a role:
--   admin · accounting · pm (project manager). What each role can do is set in the app (Settings → Permissions).

-- Settings, price list changes, subcontractors and team: one row per company (keyed by the owner's login)
create table if not exists public.app_state (
  user_id    uuid primary key default auth.uid() references auth.users(id) on delete cascade,
  data       jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);

-- Estimates (each estimate, with its areas, floor plan, schedule and scopes, is one row)
create table if not exists public.estimates (
  user_id    uuid not null default auth.uid() references auth.users(id) on delete cascade,
  id         text not null,
  data       jsonb not null,
  updated_at timestamptz not null default now(),
  primary key (user_id, id)
);

-- One-time safety copy of the data before team access is turned on (kept out of the public API)
create schema if not exists backup;
revoke all on schema backup from anon, authenticated;
do $$ begin
  if to_regclass('backup.app_state_before_team') is null then
    create table backup.app_state_before_team as select * from public.app_state;
    create table backup.estimates_before_team as select * from public.estimates;
  end if;
end $$;

-- The company: its owner is the login that already has data (or, on a new install, the first person to sign in)
create table if not exists public.company (
  owner_id   uuid primary key references auth.users(id) on delete cascade,
  created_at timestamptz not null default now()
);
insert into public.company (owner_id)
  select user_id from public.app_state
  where not exists (select 1 from public.company)
  order by updated_at asc limit 1;

-- Team logins and their roles
create table if not exists public.members (
  user_id    uuid primary key references auth.users(id) on delete cascade,
  owner_id   uuid not null references public.company(owner_id) on delete cascade,
  email      text,
  name       text,
  role       text not null default 'pending',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- roles: pending · admin · accounting · pm (project manager) · tech (mitigation technician) · declined
alter table public.members drop constraint if exists members_role_check;
alter table public.members add constraint members_role_check check (role in ('pending','admin','accounting','pm','tech','declined'));

-- Who am I? (owner, or an approved member) — used by every access rule below
create or replace function public.my_company() returns uuid
language sql stable security definer set search_path = public as $$
  select coalesce(
    (select owner_id from public.company where owner_id = auth.uid()),
    (select owner_id from public.members where user_id = auth.uid() and role in ('admin','accounting','pm','tech')))
$$;
create or replace function public.my_role() returns text
language sql stable security definer set search_path = public as $$
  select case when exists (select 1 from public.company where owner_id = auth.uid()) then 'owner'
              else (select role from public.members where user_id = auth.uid()) end
$$;
create or replace function public.my_access() returns json
language sql stable security definer set search_path = public as $$
  select json_build_object('owner', public.my_company(), 'role', public.my_role())
$$;
-- Called after someone signs up: adds them as "pending" (or makes them the owner on a brand-new install)
create or replace function public.request_access(p_name text) returns text
language plpgsql security definer set search_path = public as $$
declare o uuid; r text;
begin
  if auth.uid() is null then raise exception 'not signed in'; end if;
  r := public.my_role();
  if r is not null then return r; end if;
  select owner_id into o from public.company limit 1;
  if o is null then
    insert into public.company (owner_id) values (auth.uid());
    return 'owner';
  end if;
  insert into public.members (user_id, owner_id, email, name, role)
    values (auth.uid(), o, (select email from auth.users where id = auth.uid()), left(coalesce(p_name, ''), 80), 'pending')
    on conflict (user_id) do nothing;
  return 'pending';
end $$;
-- After someone changes their name or email in the app: keep the team list up to date
create or replace function public.sync_my_profile(p_name text) returns void
language sql security definer set search_path = public as $$
  update public.members set
    name  = coalesce(nullif(left(trim(p_name), 80), ''), name),
    email = (select email from auth.users where id = auth.uid())
  where user_id = auth.uid()
$$;
revoke all on function public.my_company(), public.my_role(), public.my_access(), public.request_access(text), public.sync_my_profile(text) from public, anon;
grant execute on function public.my_company(), public.my_role(), public.my_access(), public.request_access(text), public.sync_my_profile(text) to authenticated;

-- Access rules: only the owner and approved members see or change the company's data
alter table public.app_state enable row level security;
alter table public.estimates enable row level security;
alter table public.company   enable row level security;
alter table public.members   enable row level security;

drop policy if exists "own app_state" on public.app_state;
drop policy if exists "company app_state" on public.app_state;
create policy "company app_state" on public.app_state
  for all to authenticated
  using (user_id = (select public.my_company()))
  with check (user_id = (select public.my_company()));

drop policy if exists "own estimates" on public.estimates;
drop policy if exists "company estimates" on public.estimates;
create policy "company estimates" on public.estimates
  for all to authenticated
  using (user_id = (select public.my_company()))
  with check (user_id = (select public.my_company()));

drop policy if exists "see company" on public.company;
create policy "see company" on public.company
  for select to authenticated using (owner_id = (select public.my_company()));

-- Everyone sees their own login; the owner and admins see and manage the whole team
drop policy if exists "members read" on public.members;
create policy "members read" on public.members
  for select to authenticated
  using (user_id = auth.uid() or (owner_id = (select public.my_company()) and (select public.my_role()) in ('owner','admin')));
drop policy if exists "members manage" on public.members;
create policy "members manage" on public.members
  for update to authenticated
  using (owner_id = (select public.my_company()) and (select public.my_role()) in ('owner','admin') and user_id <> auth.uid())
  with check (owner_id = (select public.my_company()));
drop policy if exists "members remove" on public.members;
create policy "members remove" on public.members
  for delete to authenticated
  using (owner_id = (select public.my_company()) and (select public.my_role()) in ('owner','admin') and user_id <> auth.uid());

-- Customer e-signature links: the team creates a link holding a copy of the estimate or change order;
-- the customer opens it without an account and signs. Customers can only reach a link through the two
-- functions below, and only with its long random code — never the table itself.
create table if not exists public.sign_links (
  token       text primary key check (length(token) >= 32),
  owner_id    uuid not null references public.company(owner_id) on delete cascade,
  est_id      text not null,
  kind        text not null default 'estimate',
  ref_id      text,
  doc         jsonb not null,
  created_by  uuid default auth.uid(),
  created_at  timestamptz not null default now(),
  expires_at  timestamptz not null default now() + interval '60 days',
  revoked     boolean not null default false,
  viewed_at   timestamptz,
  signed_at   timestamptz,
  signed_name text,
  signature   text,
  declined_at timestamptz,
  decline_note text
);
-- kinds: estimate · co (change order) · wa (work authorization)
alter table public.sign_links drop constraint if exists sign_links_kind_check;
alter table public.sign_links add constraint sign_links_kind_check check (kind in ('estimate','co','wa'));
alter table public.sign_links enable row level security;
drop policy if exists "company sign links" on public.sign_links;
create policy "company sign links" on public.sign_links
  for all to authenticated
  using (owner_id = (select public.my_company()))
  with check (owner_id = (select public.my_company()));

-- what the customer sees when they open the link
create or replace function public.sign_get(p_token text) returns json
language plpgsql security definer set search_path = public as $$
declare r public.sign_links;
begin
  select * into r from public.sign_links where token = p_token;
  if not found or r.revoked then return json_build_object('status','missing'); end if;
  if r.signed_at is null and r.declined_at is null and r.expires_at < now() then return json_build_object('status','expired'); end if;
  if r.viewed_at is null then update public.sign_links set viewed_at = now() where token = p_token; end if;
  return json_build_object('status', case when r.signed_at is not null then 'signed' when r.declined_at is not null then 'declined' else 'open' end,
    'kind', r.kind, 'doc', r.doc, 'signed_at', r.signed_at, 'signed_name', r.signed_name);
end $$;
-- the customer signs (or declines); a link can only be answered once
create or replace function public.sign_submit(p_token text, p_name text, p_signature text, p_decline boolean default false, p_note text default null) returns text
language plpgsql security definer set search_path = public as $$
declare r public.sign_links;
begin
  select * into r from public.sign_links where token = p_token for update;
  if not found or r.revoked then return 'missing'; end if;
  if r.signed_at is not null or r.declined_at is not null then return 'done'; end if;
  if r.expires_at < now() then return 'expired'; end if;
  if p_decline then
    update public.sign_links set declined_at = now(), decline_note = left(coalesce(p_note,''), 1000) where token = p_token;
    return 'declined';
  end if;
  if coalesce(length(trim(p_name)),0) < 2 or length(p_name) > 120 then return 'bad_name'; end if;
  if p_signature is null or p_signature not like 'data:image/png;base64,%' or length(p_signature) > 400000 then return 'bad_signature'; end if;
  update public.sign_links set signed_at = now(), signed_name = trim(p_name), signature = p_signature where token = p_token;
  return 'signed';
end $$;
revoke all on function public.sign_get(text), public.sign_submit(text,text,text,boolean,text) from public;
grant execute on function public.sign_get(text), public.sign_submit(text,text,text,boolean,text) to anon, authenticated;

-- Online payment links (Stripe): the team creates a link for an invoice; the customer opens it without an account and pays.
-- The "pay" Edge Function (supabase/functions/pay) talks to Stripe and records the payment here.
create table if not exists public.pay_links (
  token        text primary key check (length(token) >= 32),
  owner_id     uuid not null references public.company(owner_id) on delete cascade,
  est_id       text not null,
  inv_id       text not null,
  amount       numeric(12,2) not null check (amount > 0 and amount < 1000000),
  doc          jsonb not null,
  created_by   uuid default auth.uid(),
  created_at   timestamptz not null default now(),
  expires_at   timestamptz not null default now() + interval '90 days',
  revoked      boolean not null default false,
  viewed_at    timestamptz,
  status       text not null default 'open' check (status in ('open','processing','paid','failed')),
  paid_at      timestamptz,
  paid_amount  numeric(12,2),
  method       text,
  stripe_session text,
  stripe_pi    text
);
alter table public.pay_links enable row level security;
drop policy if exists "company pay links" on public.pay_links;
create policy "company pay links" on public.pay_links
  for all to authenticated
  using (owner_id = (select public.my_company()))
  with check (owner_id = (select public.my_company()));

-- what the customer sees when they open a payment link
create or replace function public.pay_get(p_token text) returns json
language plpgsql security definer set search_path = public as $$
declare r public.pay_links;
begin
  select * into r from public.pay_links where token = p_token;
  if not found or r.revoked then return json_build_object('status','missing'); end if;
  if r.status = 'open' and r.expires_at < now() then return json_build_object('status','expired'); end if;
  if r.viewed_at is null then update public.pay_links set viewed_at = now() where token = p_token; end if;
  return json_build_object('status', r.status, 'amount', r.amount, 'doc', r.doc, 'paid_at', r.paid_at, 'paid_amount', r.paid_amount, 'method', r.method);
end $$;
revoke all on function public.pay_get(text) from public;
grant execute on function public.pay_get(text) to anon, authenticated;

-- QuickBooks Online connection (used only by the "qbo" Edge Function — the app and the public can't read these tables)
create table if not exists public.qbo_conn (
  owner_id      uuid primary key references public.company(owner_id) on delete cascade,
  realm_id      text not null,
  company_name  text,
  access_token  text,
  refresh_token text,
  access_exp    timestamptz,
  connected_at  timestamptz not null default now(),
  connected_by  uuid,
  last_sync     timestamptz
);
create table if not exists public.qbo_state (
  state      text primary key,
  owner_id   uuid not null references public.company(owner_id) on delete cascade,
  user_id    uuid,
  back       text not null,
  created_at timestamptz not null default now()
);
create table if not exists public.qbo_map (
  owner_id   uuid not null references public.company(owner_id) on delete cascade,
  kind       text not null,
  app_id     text not null,
  qbo_id     text not null,
  hash       text,
  updated_at timestamptz not null default now(),
  primary key (owner_id, kind, app_id)
);
alter table public.qbo_conn  enable row level security;
alter table public.qbo_state enable row level security;
alter table public.qbo_map   enable row level security;
revoke all on public.qbo_conn, public.qbo_state, public.qbo_map from anon, authenticated;

-- Keep updated_at current
create or replace function public.touch_updated_at() returns trigger
language plpgsql as $$ begin new.updated_at = now(); return new; end $$;
drop trigger if exists app_state_touch on public.app_state;
create trigger app_state_touch before update on public.app_state for each row execute function public.touch_updated_at();
drop trigger if exists estimates_touch on public.estimates;
create trigger estimates_touch before update on public.estimates for each row execute function public.touch_updated_at();
drop trigger if exists members_touch on public.members;
create trigger members_touch before update on public.members for each row execute function public.touch_updated_at();

-- Signed links show up right away on the team's screens
do $$ begin
  alter publication supabase_realtime add table public.sign_links;
exception when duplicate_object then null; end $$;
do $$ begin
  alter publication supabase_realtime add table public.pay_links;
exception when duplicate_object then null; end $$;

-- Live sync between everyone's phones and computers
do $$ begin
  alter publication supabase_realtime add table public.app_state;
exception when duplicate_object then null; end $$;
do $$ begin
  alter publication supabase_realtime add table public.estimates;
exception when duplicate_object then null; end $$;

-- Private bucket for site photos, stored in the company's folder; only the team can reach them
insert into storage.buckets (id, name, public)
values ('photos', 'photos', false)
on conflict (id) do nothing;

drop policy if exists "own photos read" on storage.objects;
drop policy if exists "own photos upload" on storage.objects;
drop policy if exists "own photos delete" on storage.objects;
drop policy if exists "company photos read" on storage.objects;
create policy "company photos read" on storage.objects
  for select to authenticated
  using (bucket_id = 'photos' and (storage.foldername(name))[1] = (select public.my_company())::text);
drop policy if exists "company photos upload" on storage.objects;
create policy "company photos upload" on storage.objects
  for insert to authenticated
  with check (bucket_id = 'photos' and (storage.foldername(name))[1] = (select public.my_company())::text);
drop policy if exists "company photos delete" on storage.objects;
create policy "company photos delete" on storage.objects
  for delete to authenticated
  using (bucket_id = 'photos' and (storage.foldername(name))[1] = (select public.my_company())::text);

-- record that this change has been run
insert into public.schema_migrations (version) values ('0001_baseline') on conflict (version) do nothing;
