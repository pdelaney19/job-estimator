-- Job Estimator — database change 0004: your website quote form
-- quote.html is a public page (no account needed). A customer fills it out and the request lands in
-- web_leads; the app moves each one into Leads. Customers can only:
--   * read your form's public details (company name, phone, logo, list of services) through quote_form()
--   * add a request through quote_submit()
-- They can never read anyone's requests. Only your team can (same company rule as everything else).
-- Safe to run more than once.

-- what the public form shows (written by the app from Settings → Website quote form)
create table if not exists public.quote_forms (
  owner_id   uuid primary key references public.company(owner_id) on delete cascade,
  enabled    boolean not null default true,
  data       jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);
alter table public.quote_forms enable row level security;
drop policy if exists "company quote form" on public.quote_forms;
create policy "company quote form" on public.quote_forms
  for all to authenticated
  using (owner_id = (select public.my_company()))
  with check (owner_id = (select public.my_company()) and (select public.my_role()) in ('owner','admin'));

-- requests waiting to be picked up by the app
create table if not exists public.web_leads (
  id          bigint generated always as identity primary key,
  owner_id    uuid not null references public.company(owner_id) on delete cascade,
  data        jsonb not null,
  created_at  timestamptz not null default now(),
  imported_at timestamptz,
  lead_id     text
);
create index if not exists web_leads_waiting on public.web_leads (owner_id, created_at) where imported_at is null;
alter table public.web_leads enable row level security;
drop policy if exists "company web leads" on public.web_leads;
create policy "company web leads" on public.web_leads
  for all to authenticated
  using (owner_id = (select public.my_company()))
  with check (owner_id = (select public.my_company()));

-- the form's public details
create or replace function public.quote_form(p_owner uuid) returns json
language plpgsql stable security definer set search_path = public as $$
declare f public.quote_forms;
begin
  select * into f from public.quote_forms where owner_id = p_owner;
  if not found then return json_build_object('status','missing'); end if;
  if not f.enabled then return json_build_object('status','off'); end if;
  return json_build_object('status','open','form',f.data);
end $$;

-- a customer sends a request
create or replace function public.quote_submit(p_owner uuid, p_data jsonb) returns text
language plpgsql security definer set search_path = public as $$
declare n int; nm text; ph text; em text;
begin
  if not exists (select 1 from public.quote_forms where owner_id = p_owner and enabled) then return 'closed'; end if;
  if p_data is null or jsonb_typeof(p_data) <> 'object' or length(p_data::text) > 8000 then return 'invalid'; end if;
  nm := trim(coalesce(p_data->>'name',''));
  ph := regexp_replace(coalesce(p_data->>'phone',''), '\D', '', 'g');
  em := trim(coalesce(p_data->>'email',''));
  if nm = '' or length(nm) > 120 or (length(ph) < 10 and em !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$') then return 'invalid'; end if;
  -- flood guard: at most 40 requests an hour per company
  select count(*) into n from public.web_leads where owner_id = p_owner and created_at > now() - interval '1 hour';
  if n >= 40 then return 'busy'; end if;
  -- the same phone number twice within 10 minutes is a double tap, not a new request
  if length(ph) >= 10 and exists (select 1 from public.web_leads where owner_id = p_owner and created_at > now() - interval '10 minutes'
       and regexp_replace(coalesce(data->>'phone',''), '\D', '', 'g') = ph) then return 'ok'; end if;
  insert into public.web_leads (owner_id, data) values (p_owner, p_data || jsonb_build_object('received', now()));
  return 'ok';
end $$;
revoke all on function public.quote_form(uuid), public.quote_submit(uuid, jsonb) from public;
grant execute on function public.quote_form(uuid), public.quote_submit(uuid, jsonb) to anon, authenticated;

-- new requests show up right away on the team's screens
do $$ begin
  alter publication supabase_realtime add table public.web_leads;
exception when duplicate_object then null; end $$;

insert into public.schema_migrations (version) values ('0004_quote_form') on conflict (version) do nothing;
