set lock_timeout = '5s';

alter table crm.tasks add column if not exists status text not null default 'todo';

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'tasks_status_known' and conrelid = 'crm.tasks'::regclass
  ) then
    alter table crm.tasks
      add constraint tasks_status_known check (status in ('todo', 'doing', 'waiting')) not valid;
  end if;
end;
$$;

alter table crm.tasks validate constraint tasks_status_known;

create table if not exists crm.task_checklist_items (
  id uuid primary key default gen_random_uuid(),
  task_id uuid not null references crm.tasks (id) on delete cascade,
  body text not null,
  done_at timestamptz,
  done_by_user_id uuid references crm.profiles (id) on delete set null,
  done_by_agent boolean not null default false,
  position integer not null default 0,
  created_at timestamptz not null default now(),
  constraint task_checklist_items_body_length check (char_length(btrim(body)) between 1 and 500),
  constraint task_checklist_items_done_by check (done_at is not null or (done_by_user_id is null and not done_by_agent))
);

create index if not exists task_checklist_items_task_idx on crm.task_checklist_items (task_id, position);
create index if not exists task_checklist_items_done_by_idx on crm.task_checklist_items (done_by_user_id) where done_by_user_id is not null;

alter table crm.task_checklist_items enable row level security;
alter table crm.task_checklist_items force row level security;

drop policy if exists task_checklist_items_select on crm.task_checklist_items;
create policy task_checklist_items_select on crm.task_checklist_items
  for select to authenticated, crm_agent
  using (task_id in (select t.id from crm.tasks t));

drop policy if exists task_checklist_items_write_member on crm.task_checklist_items;
create policy task_checklist_items_write_member on crm.task_checklist_items
  for all to authenticated
  using (
    exists (
      select 1 from crm.tasks t
      where t.id = task_checklist_items.task_id
        and t.workspace_id in (select private.user_workspace_ids())
        and (
          t.owner_id = (select private.session_user_id())
          or t.created_by_user_id = (select private.session_user_id())
        )
    )
  )
  with check (
    exists (
      select 1 from crm.tasks t
      where t.id = task_checklist_items.task_id
        and t.workspace_id in (select private.user_workspace_ids())
        and (
          t.owner_id = (select private.session_user_id())
          or t.created_by_user_id = (select private.session_user_id())
        )
    )
    and (done_by_user_id is null or done_by_user_id = (select private.session_user_id()))
  );

drop policy if exists task_checklist_items_write_agent on crm.task_checklist_items;
create policy task_checklist_items_write_agent on crm.task_checklist_items
  for all to crm_agent
  using (
    exists (
      select 1 from crm.tasks t
      where t.id = task_checklist_items.task_id
        and t.workspace_id = (select private.request_workspace_id())
        and t.created_by_agent_id = (select nullif(current_setting('app.agent_id', true), '')::uuid)
    )
  )
  with check (
    exists (
      select 1 from crm.tasks t
      where t.id = task_checklist_items.task_id
        and t.workspace_id = (select private.request_workspace_id())
        and t.created_by_agent_id = (select nullif(current_setting('app.agent_id', true), '')::uuid)
    )
    and done_by_user_id is null
  );

revoke all on crm.task_checklist_items from anon, authenticated, crm_agent;
grant select, insert, delete on crm.task_checklist_items to authenticated, crm_agent;
grant update (body, done_at, done_by_user_id, done_by_agent, position) on crm.task_checklist_items to authenticated, crm_agent;

alter table crm.task_preferences add column if not exists task_layout text not null default 'list';

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'task_preferences_task_layout' and conrelid = 'crm.task_preferences'::regclass
  ) then
    alter table crm.task_preferences
      add constraint task_preferences_task_layout check (task_layout in ('list', 'board'));
  end if;
end;
$$;

reset lock_timeout;
