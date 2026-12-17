-- Job Estimator — database change 0013: website before/after visualizer
--  • viz_log: one row per "after" picture made on viz.html (for the daily and per-visitor limits). Private to the "visualize" function.
--  • web_leads.updated_at: set when a visitor makes more pictures or asks for a quote after their request
--    was already brought into Leads, so the app picks up the new photos and notes.
-- Safe to run more than once.

create table if not exists public.viz_log (
  id         bigint generated always as identity primary key,
  owner_id   uuid not null references public.company(owner_id) on delete cascade,
  sid        text not null,
  n          int not null default 1,
  phone      text not null default '',
  lead_id    bigint,
  created_at timestamptz not null default now()
);
create index if not exists viz_log_owner on public.viz_log (owner_id, created_at);
create index if not exists viz_log_sid on public.viz_log (owner_id, sid);
alter table public.viz_log enable row level security;   -- no policies: only the visualize function (service key)
revoke all on public.viz_log from anon, authenticated;

alter table public.web_leads add column if not exists updated_at timestamptz;

insert into public.schema_migrations (version) values ('0013_visualizer') on conflict (version) do nothing;
