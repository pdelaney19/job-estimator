-- Job Estimator — database change 0011
-- Subcontractors can sign their scope of work and work order from a link, the same way customers sign estimates
-- (sign link kind 'wo'). No account needed; the sub can only see the one document the link was made for.
-- Safe to run more than once.

alter table public.sign_links drop constraint if exists sign_links_kind_check;
alter table public.sign_links add constraint sign_links_kind_check check (kind in ('estimate','co','wa','close','wo'));

insert into public.schema_migrations (version) values ('0011_sub_sign') on conflict (version) do nothing;
