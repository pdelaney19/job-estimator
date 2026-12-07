-- Job Estimator — database change 0005
--  1. The customer can sign the job's completion sign-off from a texted or emailed link (sign link kind 'close').
--  2. Ask a subcontractor for their compliance documents (insurance, W-9, license) with a link — no account needed.
--     The sub can only see what you asked for and add files to that one request. They can never see anyone's files.
--     The app picks the files up, files them under that sub, and removes them from here.
--  3. Team chat, and @tags in job notes and schedule progress notes.
-- Safe to run more than once.

-- 1. completion sign-off by link
alter table public.sign_links drop constraint if exists sign_links_kind_check;
alter table public.sign_links add constraint sign_links_kind_check check (kind in ('estimate','co','wa','close'));

-- 2. document requests to subcontractors
create table if not exists public.doc_requests (
  token      text primary key,
  owner_id   uuid not null references public.company(owner_id) on delete cascade,
  sub_id     text not null,
  data       jsonb not null default '{}'::jsonb,   -- company name/phone, sub name, which documents, a note
  created_at timestamptz not null default now(),
  expires_at timestamptz not null default now() + interval '30 days',
  revoked    boolean not null default false
);
create index if not exists doc_requests_owner on public.doc_requests (owner_id, sub_id);
alter table public.doc_requests enable row level security;
drop policy if exists "company doc requests" on public.doc_requests;
create policy "company doc requests" on public.doc_requests
  for all to authenticated
  using (owner_id = (select public.my_company()))
  with check (owner_id = (select public.my_company()));

-- files the sub sent, waiting for the app to pick them up
create table if not exists public.doc_uploads (
  id          bigint generated always as identity primary key,
  owner_id    uuid not null references public.company(owner_id) on delete cascade,
  token       text not null,
  sub_id      text not null,
  kind        text not null,
  name        text not null default '',
  mime        text not null,
  expires     date,
  data        text not null,          -- the file, base64
  created_at  timestamptz not null default now(),
  imported_at timestamptz
);
create index if not exists doc_uploads_waiting on public.doc_uploads (owner_id, created_at) where imported_at is null;
alter table public.doc_uploads enable row level security;
drop policy if exists "company doc uploads" on public.doc_uploads;
create policy "company doc uploads" on public.doc_uploads
  for all to authenticated
  using (owner_id = (select public.my_company()))
  with check (owner_id = (select public.my_company()));

-- what the sub's link shows
create or replace function public.docreq_get(p_token text) returns json
language plpgsql stable security definer set search_path = public as $$
declare r public.doc_requests;
begin
  select * into r from public.doc_requests where token = p_token;
  if not found or r.revoked then return json_build_object('status','missing'); end if;
  if r.expires_at < now() then return json_build_object('status','expired','req',r.data); end if;
  return json_build_object('status','open','req',r.data,
    'sent',(select coalesce(json_agg(json_build_object('kind',u.kind,'name',u.name,'at',u.created_at) order by u.created_at),'[]'::json)
            from public.doc_uploads u where u.token = p_token));
end $$;

-- the sub sends one file
create or replace function public.docreq_upload(p_token text, p_kind text, p_name text, p_mime text, p_data text, p_expires date)
returns text language plpgsql security definer set search_path = public as $$
declare r public.doc_requests; n int;
begin
  select * into r from public.doc_requests where token = p_token;
  if not found or r.revoked then return 'missing'; end if;
  if r.expires_at < now() then return 'expired'; end if;
  if p_kind is null or p_kind !~ '^[a-z0-9_]{1,20}$' then return 'invalid'; end if;
  if p_mime not in ('application/pdf','image/jpeg','image/png','image/webp') then return 'type'; end if;
  if p_data is null or length(p_data) < 100 then return 'invalid'; end if;
  if length(p_data) > 11000000 then return 'big'; end if;   -- about 8 MB
  select count(*) into n from public.doc_uploads where token = p_token;
  if n >= 25 then return 'busy'; end if;
  insert into public.doc_uploads (owner_id, token, sub_id, kind, name, mime, expires, data)
  values (r.owner_id, p_token, r.sub_id, p_kind, left(coalesce(p_name,''),120), p_mime, p_expires, p_data);
  return 'ok';
end $$;

revoke all on function public.docreq_get(text), public.docreq_upload(text,text,text,text,text,date) from public;
grant execute on function public.docreq_get(text), public.docreq_upload(text,text,text,text,text,date) to anon, authenticated;

-- (no live updates for doc_uploads: the rows hold whole files; the app checks for new ones every minute)

-- 3. team chat, and @tags from job notes and schedule progress notes. Only your company can read or write them.
create table if not exists public.team_messages (
  id        bigint generated always as identity primary key,
  owner_id  uuid not null references public.company(owner_id) on delete cascade,
  at        timestamptz not null default now(),
  by_email  text not null default '',
  by_name   text not null default '',
  body      text not null check (length(body) between 1 and 4000),
  est_id    text,                         -- the job it's about, if any
  ctx       text not null default '',     -- where a tag came from, e.g. "Note on Smith kitchen"
  mentions  text[] not null default '{}'  -- emails of the people tagged
);
create index if not exists team_messages_recent on public.team_messages (owner_id, at desc);
alter table public.team_messages enable row level security;
drop policy if exists "company team messages" on public.team_messages;
drop policy if exists "company team messages add" on public.team_messages;
drop policy if exists "own team messages delete" on public.team_messages;
create policy "company team messages" on public.team_messages
  for select to authenticated using (owner_id = (select public.my_company()));
create policy "company team messages add" on public.team_messages
  for insert to authenticated with check (owner_id = (select public.my_company()) and lower(by_email) = lower(coalesce(auth.jwt()->>'email','')));
create policy "own team messages delete" on public.team_messages
  for delete to authenticated using (owner_id = (select public.my_company()) and lower(by_email) = lower(coalesce(auth.jwt()->>'email','')));

do $$ begin
  alter publication supabase_realtime add table public.team_messages;
exception when duplicate_object then null; end $$;

insert into public.schema_migrations (version) values ('0005_signoff_and_sub_docs') on conflict (version) do nothing;
