-- Job Estimator — database change 0008: send email from your own Microsoft 365 / Outlook address
-- Each person connects their own mailbox once (Settings → Email). The app then sends estimates, invoices and
-- links from that address, and the email shows in their Sent Items like any other.
-- These tables hold the sign-in tokens. Only the "mail" server function can read them — not the app, not the public.
-- Safe to run more than once.

create table if not exists public.mail_conn (
  user_id       uuid primary key references auth.users(id) on delete cascade,
  owner_id      uuid not null references public.company(owner_id) on delete cascade,
  email         text not null default '',
  name          text not null default '',
  access_token  text,
  refresh_token text not null,
  access_exp    timestamptz,
  connected_at  timestamptz not null default now()
);
create table if not exists public.mail_state (
  state      text primary key,
  owner_id   uuid not null references public.company(owner_id) on delete cascade,
  user_id    uuid not null,
  back       text not null,
  created_at timestamptz not null default now()
);
alter table public.mail_conn  enable row level security;
alter table public.mail_state enable row level security;
revoke all on public.mail_conn, public.mail_state from anon, authenticated;

insert into public.schema_migrations (version) values ('0008_email') on conflict (version) do nothing;
