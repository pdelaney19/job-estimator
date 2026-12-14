-- Job Estimator — database change 0010: replies in a thread (team chat)
-- Adds reply_to to team_messages. A reply points at the message it answers; deleting that message
-- deletes its replies too. Existing messages and the read/post/delete rules stay as they are.
-- Safe to run more than once.

alter table public.team_messages
  add column if not exists reply_to bigint references public.team_messages(id) on delete cascade;

create index if not exists team_messages_thread on public.team_messages (reply_to, at) where reply_to is not null;

insert into public.schema_migrations (version) values ('0010_chat_threads') on conflict (version) do nothing;
