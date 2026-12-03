-- Job Estimator — database change 0002: error log
-- When something breaks in the app for a signed-in person, the app records the error here
-- (what went wrong, on which screen, which browser). No customer data is stored.
-- The owner and admins can read their company's errors in Company → Settings → Data & backup.
-- Safe to run more than once.

-- this change builds on 0001_baseline — stop with a clear message if this database doesn't have it
do $$ begin
  if to_regprocedure('public.my_company()') is null then
    raise exception 'This database is missing the baseline. Run this in the project that has your data (Delkos Home Services), or run 0001_baseline.sql first.';
  end if;
end $$;

create table if not exists public.client_errors (
  id         bigserial primary key,
  company    uuid default public.my_company(),
  user_id    uuid not null default auth.uid() references auth.users(id) on delete cascade,
  at         timestamptz not null default now(),
  message    text not null check (length(message) <= 500),
  detail     text check (length(detail) <= 4000),
  screen     text check (length(screen) <= 200),
  browser    text check (length(browser) <= 300),
  version    text check (length(version) <= 40)
);
create index if not exists client_errors_company_at on public.client_errors (company, at desc);

alter table public.client_errors enable row level security;

-- how many errors this person reported in the last hour (counts rows they can't otherwise read)
create or replace function public.my_recent_errors() returns int
language sql stable security definer set search_path = public as $$
  select count(*)::int from public.client_errors where user_id = auth.uid() and at > now() - interval '1 hour'
$$;
revoke all on function public.my_recent_errors() from public, anon;
grant execute on function public.my_recent_errors() to authenticated;

-- anyone signed in can add their own error reports, at most 30 an hour
drop policy if exists "report errors" on public.client_errors;
create policy "report errors" on public.client_errors
  for insert to authenticated
  with check (user_id = auth.uid() and public.my_recent_errors() < 30);

-- the owner and admins read their own company's errors
drop policy if exists "read company errors" on public.client_errors;
create policy "read company errors" on public.client_errors
  for select to authenticated
  using (company = (select public.my_company()) and (select public.my_role()) in ('owner','admin'));

-- the owner and admins can clear them
drop policy if exists "clear company errors" on public.client_errors;
create policy "clear company errors" on public.client_errors
  for delete to authenticated
  using (company = (select public.my_company()) and (select public.my_role()) in ('owner','admin'));

grant select, insert, delete on public.client_errors to authenticated;
grant usage, select on sequence public.client_errors_id_seq to authenticated;

insert into public.schema_migrations (version) values ('0002_error_log') on conflict (version) do nothing;
