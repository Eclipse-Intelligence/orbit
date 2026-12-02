set lock_timeout = '5s';

create table if not exists crm.task_columns (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references crm.workspaces (id) on delete cascade,
  kind text not null,
  name text not null,
  position integer not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint task_columns_kind check (kind in ('todo', 'doing', 'waiting', 'custom')),
  constraint task_columns_name_length check (char_length(btrim(name)) between 1 and 60),
  constraint task_columns_workspace_id_key unique (workspace_id, id)
);

create unique index if not exists task_columns_system_kind_idx on crm.task_columns (workspace_id, kind) where kind <> 'custom';
create unique index if not exists task_columns_name_idx on crm.task_columns (workspace_id, lower(btrim(name)));

alter table crm.task_columns enable row level security;
alter table crm.task_columns force row level security;

drop policy if exists task_columns_select_member on crm.task_columns;
create policy task_columns_select_member on crm.task_columns
  for select to authenticated
  using (workspace_id in (select private.user_workspace_ids()));

drop policy if exists task_columns_select_agent on crm.task_columns;
create policy task_columns_select_agent on crm.task_columns
  for select to crm_agent
  using (workspace_id = (select private.request_workspace_id()));

drop policy if exists task_columns_insert_member on crm.task_columns;
create policy task_columns_insert_member on crm.task_columns
  for insert to authenticated
  with check (workspace_id in (select private.user_workspace_ids()) and kind = 'custom');

drop policy if exists task_columns_update_member on crm.task_columns;
create policy task_columns_update_member on crm.task_columns
  for update to authenticated
  using (workspace_id in (select private.user_workspace_ids()))
  with check (workspace_id in (select private.user_workspace_ids()));

revoke all on crm.task_columns from anon, authenticated, crm_agent;
grant select on crm.task_columns to authenticated, crm_agent;
grant insert (workspace_id, kind, name, position) on crm.task_columns to authenticated;
grant update (name, position) on crm.task_columns to authenticated;

drop trigger if exists task_columns_set_updated_at on crm.task_columns;
create trigger task_columns_set_updated_at
  before update on crm.task_columns
  for each row execute function private.set_updated_at();

create or replace function private.task_columns_ensure(p_workspace uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into crm.task_columns (workspace_id, kind, name, position)
  select p_workspace, d.kind, d.name, d.position
  from (values ('todo', 'To do', 0), ('doing', 'Doing', 1), ('waiting', 'Waiting', 2)) as d (kind, name, position)
  where not exists (select 1 from crm.task_columns c where c.workspace_id = p_workspace and c.kind = d.kind)
  on conflict do nothing;
end;
$$;

revoke all on function private.task_columns_ensure(uuid) from public;

create or replace function private.task_column_of_kind(p_workspace uuid, p_kind text)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_id uuid;
begin
  select c.id into v_id from crm.task_columns c where c.workspace_id = p_workspace and c.kind = p_kind;
  if v_id is null then
    perform private.task_columns_ensure(p_workspace);
    select c.id into v_id from crm.task_columns c where c.workspace_id = p_workspace and c.kind = p_kind;
  end if;
  return v_id;
end;
$$;

revoke all on function private.task_column_of_kind(uuid, text) from public;

create or replace function private.workspace_task_columns()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform private.task_columns_ensure(new.id);
  return null;
end;
$$;

revoke all on function private.workspace_task_columns() from public;

drop trigger if exists workspaces_task_columns on crm.workspaces;
create trigger workspaces_task_columns
  after insert on crm.workspaces
  for each row execute function private.workspace_task_columns();

do $$
declare
  v_workspace uuid;
begin
  for v_workspace in select w.id from crm.workspaces w order by w.id loop
    perform private.task_columns_ensure(v_workspace);
  end loop;
end;
$$;

alter table crm.tasks add column if not exists column_id uuid;

alter table crm.tasks drop constraint if exists tasks_status_known;
alter table crm.tasks add constraint tasks_status_known check (status in ('todo', 'doing', 'waiting', 'custom')) not valid;
alter table crm.tasks validate constraint tasks_status_known;

do $$
begin
  if exists (select 1 from crm.tasks where column_id is null) then
    alter table crm.tasks disable trigger tasks_set_updated_at;
    update crm.tasks t
    set column_id = c.id
    from crm.task_columns c
    where t.column_id is null
      and c.workspace_id = t.workspace_id
      and c.kind = case when t.status in ('doing', 'waiting') then t.status else 'todo' end;
    alter table crm.tasks enable trigger tasks_set_updated_at;
  end if;
end;
$$;

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'tasks_column_fk' and conrelid = 'crm.tasks'::regclass
  ) then
    alter table crm.tasks
      add constraint tasks_column_fk foreign key (workspace_id, column_id) references crm.task_columns (workspace_id, id) not valid;
  end if;
end;
$$;

alter table crm.tasks validate constraint tasks_column_fk;
alter table crm.tasks alter column column_id set not null;

create or replace function private.task_column_place()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_kind text;
begin
  if tg_op = 'UPDATE' and new.workspace_id is distinct from old.workspace_id then
    if new.column_id is not distinct from old.column_id
      or not exists (select 1 from crm.task_columns c where c.id = new.column_id and c.workspace_id = new.workspace_id) then
      select c.kind into v_kind from crm.task_columns c where c.id = old.column_id;
      new.column_id := private.task_column_of_kind(new.workspace_id, case when v_kind in ('doing', 'waiting') then v_kind else 'todo' end);
    end if;
  elsif new.column_id is null
    or (tg_op = 'UPDATE' and new.column_id is not distinct from old.column_id and new.status is distinct from old.status) then
    if new.status is null or new.status not in ('todo', 'doing', 'waiting') then
      raise exception 'Status is todo, doing or waiting.' using errcode = '23514', constraint = 'tasks_status_known';
    end if;
    new.column_id := private.task_column_of_kind(new.workspace_id, new.status);
  end if;
  select c.kind into v_kind from crm.task_columns c where c.id = new.column_id and c.workspace_id = new.workspace_id;
  if v_kind is null then
    raise exception 'That column isn''t on this workspace''s board.' using errcode = '23503', constraint = 'tasks_column_fk';
  end if;
  new.status := v_kind;
  return new;
end;
$$;

revoke all on function private.task_column_place() from public;

drop trigger if exists tasks_column_place on crm.tasks;
create trigger tasks_column_place
  before insert or update of status, column_id, workspace_id on crm.tasks
  for each row execute function private.task_column_place();

do $$
begin
  if not exists (
    select 1 from information_schema.columns
    where table_schema = 'crm' and table_name = 'task_agent_runs' and column_name = 'placed'
  ) then
    alter table crm.task_agent_runs add column placed text;
    update crm.task_agent_runs
    set placed = case when state in ('queued', 'working') then 'doing' when state in ('needs_you', 'looks_done', 'failed', 'offline') then 'waiting' end;
  end if;
end;
$$;

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'task_agent_runs_placed' and conrelid = 'crm.task_agent_runs'::regclass
  ) then
    alter table crm.task_agent_runs
      add constraint task_agent_runs_placed check (placed is null or placed in ('doing', 'waiting')) not valid;
  end if;
end;
$$;

alter table crm.task_agent_runs validate constraint task_agent_runs_placed;

alter table crm.task_agent_runs add column if not exists skipped_column uuid;

create or replace function private.task_agent_column(p_state text)
returns text
language sql
immutable
set search_path = ''
as $$
  select case
    when p_state in ('queued', 'working') then 'doing'
    when p_state in ('needs_you', 'looks_done', 'failed', 'offline') then 'waiting'
  end;
$$;

revoke all on function private.task_agent_column(text) from public;

create or replace function private.move_task_for_agent(p_task uuid, p_kind text, p_user uuid)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_task crm.tasks;
  v_from crm.task_columns;
  v_to crm.task_columns;
  v_event uuid;
  v_created timestamptz;
  v_changes jsonb;
begin
  select t.* into v_task from crm.tasks t where t.id = p_task for no key update skip locked;
  if not found then
    return not exists (select 1 from crm.tasks t where t.id = p_task);
  end if;
  if v_task.completed_at is not null or v_task.archived_at is not null then
    return true;
  end if;
  select c.* into v_to from crm.task_columns c where c.id = private.task_column_of_kind(v_task.workspace_id, p_kind);
  if v_to.id is null or v_to.id = v_task.column_id then
    return true;
  end if;
  select c.* into v_from from crm.task_columns c where c.id = v_task.column_id;
  update crm.tasks set column_id = v_to.id where id = p_task;
  v_changes := jsonb_build_object(
    'fields', jsonb_build_array('status', 'columnId'),
    'before', jsonb_build_object('status', v_task.status, 'columnId', v_task.column_id, 'columnName', v_from.name),
    'after', jsonb_build_object('status', v_to.kind, 'columnId', v_to.id, 'columnName', v_to.name)
  );
  insert into crm.audit_events (workspace_id, event_type, entity_type, entity_id, actor_type, actor_user_id, source, operation, changes)
  values (v_task.workspace_id, 'task.updated', 'task', p_task, 'user', p_user, 'assistant', 'agent_move_task', v_changes)
  returning id, created_at into v_event, v_created;
  insert into crm.webhook_deliveries (workspace_id, endpoint_id, event_id, event_type, payload)
  select v_task.workspace_id, endpoint.id, v_event, 'task.updated', jsonb_build_object(
    'id', v_event,
    'type', 'task.updated',
    'createdAt', private.handover_instant(v_created),
    'workspaceId', v_task.workspace_id,
    'entity', jsonb_build_object('type', 'task', 'id', p_task),
    'actor', jsonb_build_object('type', 'user', 'userId', p_user, 'agentId', null),
    'source', 'assistant',
    'sourceUrl', null,
    'data', v_changes
  )
  from crm.webhook_endpoints endpoint
  where endpoint.workspace_id = v_task.workspace_id
    and endpoint.archived_at is null
    and endpoint.enabled
    and ('task.updated' = any(endpoint.events) or '*' = any(endpoint.events));
  return true;
end;
$$;

revoke all on function private.move_task_for_agent(uuid, text, uuid) from public;

create or replace function private.sync_task_agent_run(p_conversation uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_conversation crm.assistant_conversations;
  v_task crm.tasks;
  v_state text;
  v_placed text;
  v_skipped uuid;
  v_column text;
begin
  select c.task_id into v_conversation.task_id from crm.assistant_conversations c where c.id = p_conversation;
  if not found or v_conversation.task_id is null then
    return;
  end if;
  perform pg_advisory_xact_lock(hashtextextended('task-agent-run|' || v_conversation.task_id::text, 0));
  select c.* into v_conversation from crm.assistant_conversations c where c.id = p_conversation;
  select t.* into v_task from crm.tasks t where t.id = v_conversation.task_id;
  if not found
    or v_task.workspace_id <> v_conversation.workspace_id
    or coalesce(v_task.owner_id, v_task.created_by_user_id) is distinct from v_conversation.user_id then
    return;
  end if;
  v_state := case v_conversation.task_run_state
    when 'queued' then 'queued'
    when 'running' then case when exists (
        select 1 from crm.assistant_messages m, jsonb_array_elements(m.actions) card
        where m.conversation_id = v_conversation.id and m.companion_job_id = v_conversation.task_run_job_id and m.actions is not null
          and card ->> 'status' = 'pending' and card -> 'agent' ->> 'jobId' = v_conversation.task_run_job_id::text
      ) then 'needs_you' else 'working' end
    when 'done' then case when v_task.completed_at is null and v_task.archived_at is null and exists (
        select 1 from crm.task_done_offers o where o.task_id = v_task.id and o.kind = 'agent' and o.state = 'offered'
      ) then 'looks_done' end
    when 'failed' then 'failed'
    when 'offline' then 'offline'
    when 'stopped' then 'stopped'
  end;
  if v_state in ('failed', 'offline', 'stopped') and v_conversation.task_run_dismissed_job_id is not distinct from v_conversation.task_run_job_id then
    v_state := null;
  end if;
  if v_task.archived_at is not null or v_task.completed_at is not null then
    v_state := null;
  end if;
  if v_state is null then
    delete from crm.task_agent_runs where task_id = v_task.id;
    return;
  end if;
  select r.placed, r.skipped_column into v_placed, v_skipped from crm.task_agent_runs r where r.task_id = v_task.id;
  insert into crm.task_agent_runs (task_id, state, changed_at) values (v_task.id, v_state, now())
  on conflict (task_id) do update
    set state = excluded.state,
        changed_at = case when crm.task_agent_runs.state = excluded.state then crm.task_agent_runs.changed_at else excluded.changed_at end;
  v_column := private.task_agent_column(v_state);
  if v_column is null then
    update crm.task_agent_runs set placed = null, skipped_column = null
    where task_id = v_task.id and (placed is not null or skipped_column is not null);
  elsif v_column is distinct from v_placed or v_skipped is not null then
    if v_column is not distinct from v_placed and v_task.column_id is distinct from v_skipped then
      update crm.task_agent_runs set skipped_column = null where task_id = v_task.id;
    elsif private.move_task_for_agent(v_task.id, v_column, v_conversation.user_id) then
      update crm.task_agent_runs set placed = v_column, skipped_column = null where task_id = v_task.id;
    else
      update crm.task_agent_runs set placed = v_column, skipped_column = v_task.column_id where task_id = v_task.id;
    end if;
  end if;
end;
$$;

revoke all on function private.sync_task_agent_run(uuid) from public;

create or replace function private.place_task_agent_runs()
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_run record;
  v_count integer := 0;
  v_column text;
  v_user uuid;
  v_skipped uuid;
  v_now uuid;
begin
  for v_run in
    select r.task_id from crm.task_agent_runs r
    where r.skipped_column is not null
    order by r.task_id
    limit 500
  loop
    if not pg_try_advisory_xact_lock(hashtextextended('task-agent-run|' || v_run.task_id::text, 0)) then
      continue;
    end if;
    v_column := null;
    v_skipped := null;
    select private.task_agent_column(r.state), r.skipped_column into v_column, v_skipped
    from crm.task_agent_runs r
    where r.task_id = v_run.task_id;
    if v_skipped is null then
      continue;
    end if;
    select coalesce(t.owner_id, t.created_by_user_id), t.column_id into v_user, v_now from crm.tasks t where t.id = v_run.task_id;
    if v_column is null or v_now is distinct from v_skipped then
      update crm.task_agent_runs set skipped_column = null where task_id = v_run.task_id;
      continue;
    end if;
    if v_user is not null and private.move_task_for_agent(v_run.task_id, v_column, v_user) then
      update crm.task_agent_runs set placed = v_column, skipped_column = null where task_id = v_run.task_id;
      v_count := v_count + 1;
    end if;
  end loop;
  return v_count;
end;
$$;

revoke all on function private.place_task_agent_runs() from public;
grant execute on function private.place_task_agent_runs() to crm_app;

create or replace function private.offer_task_done_by_agent(p_task uuid, p_user uuid)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform pg_advisory_xact_lock(hashtextextended('task-done|' || p_task::text, 0));
  perform 1 from crm.tasks t
  where t.id = p_task
    and t.completed_at is null
    and t.archived_at is null
    and coalesce(t.owner_id, t.created_by_user_id) = p_user
    and exists (
      select 1 from crm.assistant_conversations c
      where c.task_id = t.id and c.user_id = p_user and c.workspace_id = t.workspace_id
    )
    and not exists (
      select 1 from crm.task_checklist_items ci
      where ci.task_id = t.id and ci.done_at is null
    );
  if not found then
    return false;
  end if;
  if exists (select 1 from crm.task_done_offers o where o.task_id = p_task and o.state = 'offered') then
    return true;
  end if;
  insert into crm.task_done_offers (task_id, activity_id, kind, note)
  values (p_task, null, 'agent', 'Orbit Agent finished this task.');
  return true;
end;
$$;

revoke all on function private.offer_task_done_by_agent(uuid, uuid) from public;
grant execute on function private.offer_task_done_by_agent(uuid, uuid) to crm_app;

create or replace function private.remove_task_column(p_user uuid, p_workspace uuid, p_column uuid)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_column crm.task_columns;
  v_todo crm.task_columns;
  v_event uuid;
  v_created timestamptz;
  v_changes jsonb;
begin
  if not exists (select 1 from crm.workspace_members m where m.workspace_id = p_workspace and m.user_id = p_user) then
    raise exception 'Column not found.' using errcode = 'P0002';
  end if;
  perform pg_advisory_xact_lock(hashtextextended(p_workspace::text || ':task_columns', 0));
  select c.* into v_column from crm.task_columns c where c.id = p_column and c.workspace_id = p_workspace;
  if not found then
    raise exception 'Column not found.' using errcode = 'P0002';
  end if;
  if v_column.kind <> 'custom' then
    raise exception '% can''t be removed.', v_column.name using errcode = '22023';
  end if;
  select c.* into v_todo from crm.task_columns c where c.id = private.task_column_of_kind(p_workspace, 'todo');
  perform 1 from crm.tasks t where t.column_id = p_column order by t.id for no key update;
  perform 1 from crm.task_columns c where c.id = p_column for update;
  perform pg_advisory_xact_lock(hashtextextended('task-agent-run|' || held.id::text, 0))
  from (select t.id from crm.tasks t where t.column_id = p_column order by t.id) held;
  update crm.task_agent_runs r set skipped_column = v_todo.id
  from crm.tasks t
  where t.id = r.task_id and t.column_id = p_column and r.skipped_column = p_column;
  with moved as (
    update crm.tasks t set column_id = v_todo.id
    where t.column_id = p_column
    returning t.id, t.completed_at, t.archived_at
  ),
  events as (
    insert into crm.audit_events (workspace_id, event_type, entity_type, entity_id, actor_type, source, operation, changes)
    select p_workspace, 'task.updated', 'task', moved.id, 'system', 'web', 'remove_task_column', jsonb_build_object(
      'fields', jsonb_build_array('status', 'columnId'),
      'before', jsonb_build_object('status', 'custom', 'columnId', p_column, 'columnName', v_column.name),
      'after', jsonb_build_object('status', v_todo.kind, 'columnId', v_todo.id, 'columnName', v_todo.name),
      'columnRemoved', true
    )
    from moved
    where moved.completed_at is null and moved.archived_at is null
    returning id, event_type, entity_type, entity_id, changes, created_at
  )
  insert into crm.webhook_deliveries (workspace_id, endpoint_id, event_id, event_type, payload)
  select p_workspace, endpoint.id, events.id, events.event_type, jsonb_build_object(
    'id', events.id,
    'type', events.event_type,
    'createdAt', private.handover_instant(events.created_at),
    'workspaceId', p_workspace,
    'entity', jsonb_build_object('type', events.entity_type, 'id', events.entity_id),
    'actor', jsonb_build_object('type', 'system', 'userId', null, 'agentId', null),
    'source', 'web',
    'sourceUrl', null,
    'data', events.changes
  )
  from events
  join crm.webhook_endpoints endpoint
    on endpoint.workspace_id = p_workspace
   and endpoint.archived_at is null
   and endpoint.enabled
   and (events.event_type = any(endpoint.events) or '*' = any(endpoint.events));
  delete from crm.task_columns where id = p_column;
  update crm.task_columns c
  set position = ranked.position
  from (
    select c2.id, (row_number() over (order by case when c2.kind = 'todo' then 0 else 1 end, c2.position, c2.created_at, c2.id) - 1)::integer as position
    from crm.task_columns c2
    where c2.workspace_id = p_workspace
  ) ranked
  where c.id = ranked.id and c.position is distinct from ranked.position;
  v_changes := jsonb_build_object('before', jsonb_build_object('name', v_column.name, 'kind', v_column.kind), 'movedTo', jsonb_build_object('id', v_todo.id, 'name', v_todo.name));
  insert into crm.audit_events (workspace_id, event_type, entity_type, entity_id, actor_type, actor_user_id, source, operation, changes)
  values (p_workspace, 'task_column.removed', 'task_column', p_column, 'user', p_user, 'web', 'remove_task_column', v_changes)
  returning id, created_at into v_event, v_created;
  insert into crm.webhook_deliveries (workspace_id, endpoint_id, event_id, event_type, payload)
  select p_workspace, endpoint.id, v_event, 'task_column.removed', jsonb_build_object(
    'id', v_event,
    'type', 'task_column.removed',
    'createdAt', private.handover_instant(v_created),
    'workspaceId', p_workspace,
    'entity', jsonb_build_object('type', 'task_column', 'id', p_column),
    'actor', jsonb_build_object('type', 'user', 'userId', p_user, 'agentId', null),
    'source', 'web',
    'sourceUrl', null,
    'data', v_changes
  )
  from crm.webhook_endpoints endpoint
  where endpoint.workspace_id = p_workspace
    and endpoint.archived_at is null
    and endpoint.enabled
    and ('task_column.removed' = any(endpoint.events) or '*' = any(endpoint.events));
  return v_column.name;
end;
$$;

revoke all on function private.remove_task_column(uuid, uuid, uuid) from public;
grant execute on function private.remove_task_column(uuid, uuid, uuid) to crm_app;

reset lock_timeout;

create index concurrently if not exists tasks_column_idx on crm.tasks (column_id);
