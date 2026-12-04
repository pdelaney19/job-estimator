-- Job Estimator — database change 0003: the customer's signed copy
-- After signing, the customer's link becomes their copy of the document. This lets that page show
-- their signature too (only once it's signed, and only to someone who has the link's long random code).
-- Safe to run more than once.

create or replace function public.sign_get(p_token text) returns json
language plpgsql security definer set search_path = public as $$
declare r public.sign_links;
begin
  select * into r from public.sign_links where token = p_token;
  if not found or r.revoked then return json_build_object('status','missing'); end if;
  if r.signed_at is null and r.declined_at is null and r.expires_at < now() then return json_build_object('status','expired'); end if;
  if r.viewed_at is null then update public.sign_links set viewed_at = now() where token = p_token; end if;
  return json_build_object('status', case when r.signed_at is not null then 'signed' when r.declined_at is not null then 'declined' else 'open' end,
    'kind', r.kind, 'doc', r.doc, 'signed_at', r.signed_at, 'signed_name', r.signed_name,
    'signature', case when r.signed_at is not null then r.signature else null end);
end $$;
revoke all on function public.sign_get(text) from public;
grant execute on function public.sign_get(text) to anon, authenticated;

insert into public.schema_migrations (version) values ('0003_signed_copy') on conflict (version) do nothing;
