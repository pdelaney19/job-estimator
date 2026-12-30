-- Job Estimator — database change 0014: subcontractors' Social Security numbers
--  • sub_tax: one row per sub who uses an SSN instead of an EIN. Kept apart from the shared company data on purpose:
--    that data is copied to every team member's device, this is not. Only the owner, admins and accounting can read or change it.
--    It isn't part of the automatic backups either.
-- Safe to run more than once.

create table if not exists public.sub_tax (
  owner_id   uuid not null references public.company(owner_id) on delete cascade,
  sub_id     text not null,
  ssn        text not null check (ssn ~ '^[0-9]{9}$'),
  updated_at timestamptz not null default now(),
  primary key (owner_id, sub_id)
);
alter table public.sub_tax enable row level security;
revoke all on public.sub_tax from anon, authenticated;
grant select, insert, update, delete on public.sub_tax to authenticated;
drop policy if exists "company sub tax" on public.sub_tax;
create policy "company sub tax" on public.sub_tax for all to authenticated
  using (owner_id = (select public.my_company()) and (select public.my_role()) in ('owner','admin','accounting'))
  with check (owner_id = (select public.my_company()) and (select public.my_role()) in ('owner','admin','accounting'));

insert into public.schema_migrations (version) values ('0014_sub_tax') on conflict (version) do nothing;
