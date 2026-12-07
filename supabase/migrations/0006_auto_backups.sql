-- Job Estimator — database change 0006: automatic backups
-- Every night Supabase itself copies your whole company's data (settings, price list changes, subs, team,
-- leads, customers, every estimate and job, kitchen catalogs) into auto_backups. It runs on Supabase's servers,
-- so it happens even when nobody has the app open. It skips a night when nothing changed.
-- Kept: every backup from the last 14 days, plus the first backup of each month for 12 months.
-- The owner and admins can see the list, make one now, download one, or restore one in the app
-- (Settings → Data & backup). Restoring first saves a copy of how things are right now, so a restore can be undone.
-- Photos and uploaded files stay in Supabase Storage and are not deleted by a restore.
-- Safe to run more than once.

do $$ begin
  if to_regprocedure('public.my_company()') is null then
    raise exception 'This database is missing the baseline. Run this in the project that has your data (Delkos Home Services).';
  end if;
end $$;

create table if not exists public.auto_backups (
  id           bigint generated always as identity primary key,
  owner_id     uuid not null references public.company(owner_id) on delete cascade,
  taken_at     timestamptz not null default now(),
  kind         text not null default 'nightly' check (kind in ('nightly','manual','before-restore')),
  by_name      text not null default '',
  n_estimates  int not null default 0,
  bytes        int not null default 0,
  data_at      timestamptz,             -- newest change included (used to skip nights with no changes)
  app_state    jsonb not null,
  estimates    jsonb not null           -- [{id, data, updated_at}, …]
);
create index if not exists auto_backups_owner on public.auto_backups (owner_id, taken_at desc);
alter table public.auto_backups enable row level security;
-- owner and admins can see their company's backups; nobody can change or add them directly
drop policy if exists "company backups read" on public.auto_backups;
create policy "company backups read" on public.auto_backups
  for select to authenticated
  using (owner_id = (select public.my_company()) and (select public.my_role()) in ('owner','admin'));

-- take one company's backup
create or replace function public.backup_take(p_owner uuid, p_kind text, p_by text default '') returns bigint
language plpgsql security definer set search_path = public as $$
declare st jsonb; es jsonb; n int; latest timestamptz; prev timestamptz; new_id bigint;
begin
  select data, updated_at into st, latest from public.app_state where user_id = p_owner;
  if st is null then return null; end if;
  select coalesce(jsonb_agg(jsonb_build_object('id', id, 'data', data, 'updated_at', updated_at) order by id), '[]'::jsonb),
         count(*), greatest(latest, max(updated_at))
    into es, n, latest
    from public.estimates where user_id = p_owner;
  if p_kind = 'nightly' then
    select max(data_at) into prev from public.auto_backups where owner_id = p_owner;
    if prev is not null and latest is not null and latest <= prev then return null; end if;  -- nothing changed
  end if;
  insert into public.auto_backups (owner_id, kind, by_name, n_estimates, bytes, data_at, app_state, estimates)
  values (p_owner, p_kind, left(coalesce(p_by,''), 80), n, length(st::text) + length(es::text), latest, st, es)
  returning id into new_id;
  -- keep the last 14 days, plus the first backup of each month for 12 months
  delete from public.auto_backups b
   where b.owner_id = p_owner and b.taken_at < now() - interval '14 days'
     and (b.taken_at < now() - interval '12 months'
          or b.id <> (select b2.id from public.auto_backups b2
                       where b2.owner_id = p_owner and date_trunc('month', b2.taken_at) = date_trunc('month', b.taken_at)
                       order by b2.taken_at asc limit 1));
  return new_id;
end $$;
revoke all on function public.backup_take(uuid, text, text) from public, anon, authenticated;

-- the nightly job: every company
create or replace function public.backup_all() returns int
language plpgsql security definer set search_path = public as $$
declare c record; k int := 0;
begin
  for c in select owner_id from public.company loop
    begin
      if public.backup_take(c.owner_id, 'nightly') is not null then k := k + 1; end if;
    exception when others then null;  -- one company's problem never stops the others
    end;
  end loop;
  return k;
end $$;
revoke all on function public.backup_all() from public, anon, authenticated;

-- "Back up now" button (owner/admin), at most once every 5 minutes
create or replace function public.backup_now(p_by text default '') returns json
language plpgsql security definer set search_path = public as $$
declare me uuid := public.my_company(); id bigint;
begin
  if me is null or public.my_role() not in ('owner','admin') then return json_build_object('status','denied'); end if;
  if exists (select 1 from public.auto_backups where owner_id = me and kind = 'manual' and taken_at > now() - interval '5 minutes') then
    return json_build_object('status','recent'); end if;
  id := public.backup_take(me, 'manual', p_by);
  return json_build_object('status', case when id is null then 'empty' else 'ok' end, 'id', id);
end $$;
revoke all on function public.backup_now(text) from public, anon;
grant execute on function public.backup_now(text) to authenticated;

-- restore one backup (owner/admin). Saves how things are right now first, so it can be undone.
create or replace function public.backup_restore(p_id bigint, p_by text default '') returns json
language plpgsql security definer set search_path = public as $$
declare me uuid := public.my_company(); b public.auto_backups; safety bigint;
begin
  if me is null or public.my_role() not in ('owner','admin') then return json_build_object('status','denied'); end if;
  select * into b from public.auto_backups where id = p_id and owner_id = me;
  if not found then return json_build_object('status','missing'); end if;
  safety := public.backup_take(me, 'before-restore', p_by);
  update public.app_state set data = b.app_state, updated_at = now() where user_id = me;
  if not found then insert into public.app_state (user_id, data) values (me, b.app_state); end if;
  delete from public.estimates where user_id = me
     and id not in (select e->>'id' from jsonb_array_elements(b.estimates) e);
  insert into public.estimates (user_id, id, data, updated_at)
  select me, e->>'id', e->'data', now() from jsonb_array_elements(b.estimates) e
  on conflict (user_id, id) do update set data = excluded.data, updated_at = now();
  return json_build_object('status','ok','safety',safety,'estimates',b.n_estimates);
end $$;
revoke all on function public.backup_restore(bigint, text) from public, anon;
grant execute on function public.backup_restore(bigint, text) to authenticated;

-- run every night at 2:15 am Eastern (7:15 UTC)
create extension if not exists pg_cron with schema pg_catalog;
grant usage on schema cron to postgres;
do $$ begin perform cron.unschedule('estimator-nightly-backup'); exception when others then null; end $$;
select cron.schedule('estimator-nightly-backup', '15 7 * * *', 'select public.backup_all()');

-- the first backup, right now
select public.backup_all();

insert into public.schema_migrations (version) values ('0006_auto_backups') on conflict (version) do nothing;
