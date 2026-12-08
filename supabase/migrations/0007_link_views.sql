-- Job Estimator — database change 0007: see when the customer looks at what you sent
-- Counts each time the customer opens a sign link (estimate, change order, work authorization, sign-off)
-- or a pay link, and keeps the last time. Opens by you or your team (anyone signed in to the app) don't count,
-- and reloading the page within 30 minutes counts as the same look.
-- Safe to run more than once.

alter table public.sign_links add column if not exists view_count int not null default 0;
alter table public.sign_links add column if not exists last_viewed_at timestamptz;
alter table public.pay_links  add column if not exists view_count int not null default 0;
alter table public.pay_links  add column if not exists last_viewed_at timestamptz;

create or replace function public.sign_get(p_token text) returns json
language plpgsql security definer set search_path = public as $$
declare r public.sign_links;
begin
  select * into r from public.sign_links where token = p_token;
  if not found or r.revoked then return json_build_object('status','missing'); end if;
  if r.signed_at is null and r.declined_at is null and r.expires_at < now() then return json_build_object('status','expired'); end if;
  if auth.uid() is null then
    update public.sign_links set
      viewed_at = coalesce(viewed_at, now()),
      view_count = view_count + case when last_viewed_at is null or last_viewed_at < now() - interval '30 minutes' then 1 else 0 end,
      last_viewed_at = now()
    where token = p_token;
  end if;
  return json_build_object('status', case when r.signed_at is not null then 'signed' when r.declined_at is not null then 'declined' else 'open' end,
    'kind', r.kind, 'doc', r.doc, 'signed_at', r.signed_at, 'signed_name', r.signed_name,
    'signature', case when r.signed_at is not null then r.signature else null end);
end $$;
revoke all on function public.sign_get(text) from public;
grant execute on function public.sign_get(text) to anon, authenticated;

create or replace function public.pay_get(p_token text) returns json
language plpgsql security definer set search_path = public as $$
declare r public.pay_links;
begin
  select * into r from public.pay_links where token = p_token;
  if not found or r.revoked then return json_build_object('status','missing'); end if;
  if r.status = 'open' and r.expires_at < now() then return json_build_object('status','expired'); end if;
  if auth.uid() is null then
    update public.pay_links set
      viewed_at = coalesce(viewed_at, now()),
      view_count = view_count + case when last_viewed_at is null or last_viewed_at < now() - interval '30 minutes' then 1 else 0 end,
      last_viewed_at = now()
    where token = p_token;
  end if;
  return json_build_object('status', r.status, 'amount', r.amount, 'doc', r.doc, 'paid_at', r.paid_at, 'paid_amount', r.paid_amount, 'method', r.method);
end $$;
revoke all on function public.pay_get(text) from public;
grant execute on function public.pay_get(text) to anon, authenticated;

insert into public.schema_migrations (version) values ('0007_link_views') on conflict (version) do nothing;
