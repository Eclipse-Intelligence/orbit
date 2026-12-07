set lock_timeout = '5s';

create table if not exists crm.meeting_briefs (
  event_id uuid primary key references crm.calendar_events (id) on delete cascade,
  user_id uuid not null references crm.profiles (id) on delete cascade,
  workspace_id uuid not null references crm.workspaces (id) on delete cascade,
  content jsonb,
  basis jsonb,
  posts jsonb not null default '{}'::jsonb,
  failures smallint not null default 0,
  started_at timestamptz,
  prepared_at timestamptz,
  checked_at timestamptz not null default '-infinity',
  created_at timestamptz not null default now()
);

alter table crm.meeting_briefs drop constraint if exists meeting_briefs_ready;
alter table crm.meeting_briefs
  add constraint meeting_briefs_ready check (content is null or (basis is not null and prepared_at is not null));

create index if not exists meeting_briefs_user_idx on crm.meeting_briefs (user_id);
create index if not exists meeting_briefs_workspace_idx on crm.meeting_briefs (workspace_id);

alter table crm.meeting_briefs enable row level security;
alter table crm.meeting_briefs force row level security;

drop policy if exists meeting_briefs_own on crm.meeting_briefs;
create policy meeting_briefs_own on crm.meeting_briefs for all to authenticated
  using (
    user_id = (select private.session_user_id())
    and workspace_id in (select private.user_workspace_ids())
  )
  with check (
    user_id = (select private.session_user_id())
    and workspace_id in (select private.user_workspace_ids())
    and exists (
      select 1 from crm.calendar_events e
      where e.id = meeting_briefs.event_id and e.user_id = meeting_briefs.user_id and e.workspace_id = meeting_briefs.workspace_id
    )
  );

revoke all on crm.meeting_briefs from anon, authenticated, crm_agent;
grant select, insert, update, delete on crm.meeting_briefs to authenticated;

create or replace function private.meeting_brief_leaves_workspace()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  delete from crm.meeting_briefs where event_id = new.id;
  return null;
end;
$$;

revoke all on function private.meeting_brief_leaves_workspace() from public;

drop trigger if exists calendar_events_brief_workspace on crm.calendar_events;
create trigger calendar_events_brief_workspace
  after update of workspace_id on crm.calendar_events
  for each row
  when (old.workspace_id is distinct from new.workspace_id)
  execute function private.meeting_brief_leaves_workspace();

reset lock_timeout;
