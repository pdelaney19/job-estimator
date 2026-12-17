-- Job Estimator — database change 0012: push notifications
--  • push_subs: each phone or computer someone turned push notifications on for (each person sees and removes only their own)
--  • push_keys / push_log: private to the "push" function (its key pair, and which events it already sent)
--  • when a customer or sub signs or declines, a payment status changes, or a website request arrives,
--    the database asks the "push" function to send the notification. If that fails, the signature or payment is never affected.
-- Deploy the "push" Edge Function (JWT verification off) before or after running this. Safe to run more than once.

create extension if not exists pg_net;

create table if not exists public.push_subs (
  endpoint   text primary key,
  owner_id   uuid not null references public.company(owner_id) on delete cascade,
  user_id    uuid not null default auth.uid(),
  p256dh     text not null,
  auth       text not null,
  device     text not null default '',
  created_at timestamptz not null default now()
);
create index if not exists push_subs_owner on public.push_subs (owner_id);
alter table public.push_subs enable row level security;
drop policy if exists "own push devices" on public.push_subs;
create policy "own push devices" on public.push_subs
  for all to authenticated
  using (user_id = auth.uid())
  with check (user_id = auth.uid() and owner_id = (select public.my_company()));

create table if not exists public.push_keys (
  id          int primary key default 1 check (id = 1),
  public_key  text not null,
  private_jwk jsonb not null,
  created_at  timestamptz not null default now()
);
alter table public.push_keys enable row level security;   -- no policies: only the push function (service key) can read it
revoke all on public.push_keys from anon, authenticated;

create table if not exists public.push_log (
  key text primary key,
  at  timestamptz not null default now()
);
alter table public.push_log enable row level security;    -- no policies: only the push function
revoke all on public.push_log from anon, authenticated;

create or replace function public.push_hook() returns trigger
language plpgsql security definer set search_path = public as $$
declare b jsonb;
begin
  if tg_table_name = 'sign_links' then
    if (new.signed_at is not null and old.signed_at is null) or (new.declined_at is not null and old.declined_at is null) then
      b := jsonb_build_object('action','event','table','sign_links','token',new.token);
    end if;
  elsif tg_table_name = 'pay_links' then
    if new.status is distinct from old.status and new.status in ('paid','processing','failed') then
      b := jsonb_build_object('action','event','table','pay_links','token',new.token);
    end if;
  elsif tg_table_name = 'web_leads' then
    b := jsonb_build_object('action','event','table','web_leads','id',new.id);
  end if;
  if b is not null then
    begin
      perform net.http_post(
        url := 'https://aisvhweorteleearbtoi.supabase.co/functions/v1/push',
        body := b,
        headers := '{"Content-Type":"application/json"}'::jsonb);
    exception when others then null;  -- never block a signature, payment or request
    end;
  end if;
  return new;
end $$;
revoke all on function public.push_hook() from public, anon, authenticated;

drop trigger if exists push_sign on public.sign_links;
create trigger push_sign after update on public.sign_links for each row execute function public.push_hook();
drop trigger if exists push_pay on public.pay_links;
create trigger push_pay after update on public.pay_links for each row execute function public.push_hook();
drop trigger if exists push_lead on public.web_leads;
create trigger push_lead after insert on public.web_leads for each row execute function public.push_hook();

insert into public.schema_migrations (version) values ('0012_push') on conflict (version) do nothing;
