-- Job Estimator — database change 0009: lock tables that belong to a different app
-- Supabase flagged 26 tables in this project that the Job Estimator doesn't use (they were made by another
-- program built with Prisma: Job, Client, Contractor, Invoice, PasswordResetToken, …). Their Row-Level Security
-- was off, so anyone with the project address could read, change or delete them through the public API.
-- This turns RLS on with no access rules and removes public access. Nothing is deleted.
-- A server app that connects straight to the database (like Prisma does) keeps working; only the public API is closed.
-- Safe to run more than once.

do $$
declare t text;
begin
  foreach t in array array[
    '_prisma_migrations','Job','Photo','_ClientProperties','Property','EstimateAttachment','Contractor',
    'ContractorEstimate','VendorContractorLink','VendorPropertyLink','ComplianceDocument','EstimateDraft',
    'Notification','EstimateRequest','PricingSheet','Company','VendorClientLink','ContractorComplianceDocument',
    'ClientUser','PasswordResetToken','EnterpriseInquiry','CompanyUser','Client','Invoice','EstimateResponse','ClientInvoice'
  ] loop
    if to_regclass(format('public.%I', t)) is not null then
      execute format('alter table public.%I enable row level security', t);
      execute format('revoke all on table public.%I from anon, authenticated', t);
    end if;
  end loop;
end $$;

insert into public.schema_migrations (version) values ('0009_lock_other_app_tables') on conflict (version) do nothing;

-- Optional: see how many rows each of those tables holds (run separately if you're curious whether that other app has data)
-- select relname as table_name, n_live_tup as rows from pg_stat_user_tables
--  where schemaname = 'public' and relname in ('Job','Client','Contractor','Invoice','ClientUser','CompanyUser','PasswordResetToken','Company')
--  order by relname;
