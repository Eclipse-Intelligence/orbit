set lock_timeout = '5s';

create or replace function private.assistant_waiting_conversations(p_limit integer)
returns table (conversation_id uuid, workspace_id uuid, user_id uuid)
language plpgsql
security definer
set search_path = ''
as $$
begin
  if current_user not in ('crm_app', 'postgres') then
    raise exception 'forbidden' using errcode = '42501';
  end if;
  return query
  select c.id, c.workspace_id, c.user_id
  from crm.assistant_conversations c
  where c.id in (
      select m.conversation_id from crm.assistant_messages m
      where m.steering = 'waiting' and m.role = 'user' and m.created_at < now() - interval '1 minute'
    )
    and c.archived_at is null
    and c.task_id is null
    and (c.turn_until is null or c.turn_until < now())
    and not exists (
      select 1 from crm.ai_companion_jobs j where j.conversation_id = c.id and j.status in ('queued', 'running')
    )
    and not exists (
      select 1 from crm.assistant_messages m
      where m.conversation_id = c.id and (m.actions @> '[{"status":"pending"}]'::jsonb or m.actions @> '[{"status":"running"}]'::jsonb)
    )
  order by c.updated_at
  limit greatest(1, least(p_limit, 20));
end;
$$;

revoke all on function private.assistant_waiting_conversations(integer) from public;
grant execute on function private.assistant_waiting_conversations(integer) to crm_app;

create or replace function private.task_run_note(p_task uuid, p_id uuid, p_content text, p_context text)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_conversation crm.assistant_conversations;
begin
  if current_user not in ('crm_app', 'postgres') then
    raise exception 'forbidden' using errcode = '42501';
  end if;
  if p_content is null or btrim(p_content) = '' then
    return false;
  end if;
  select c.* into v_conversation
  from crm.assistant_conversations c
  join crm.tasks t on t.id = c.task_id and t.workspace_id = c.workspace_id
  where c.task_id = p_task
    and c.user_id = coalesce(t.owner_id, t.created_by_user_id)
    and t.completed_at is null and t.archived_at is null
  for update of c;
  if not found then
    return false;
  end if;
  if not exists (
    select 1 from crm.ai_companion_jobs j
    where j.conversation_id = v_conversation.id and j.task_run
      and j.status in ('queued', 'running') and j.finished_at is null
  ) then
    return false;
  end if;
  insert into crm.assistant_messages (id, conversation_id, workspace_id, user_id, role, content, page_context, steering, model)
  values (p_id, v_conversation.id, v_conversation.workspace_id, v_conversation.user_id, 'user', left(p_content, 4000), nullif(left(coalesce(p_context, ''), 60000), ''), 'waiting', 'orbit-update')
  on conflict (id) do nothing;
  return true;
end;
$$;

revoke all on function private.task_run_note(uuid, uuid, text, text) from public;
grant execute on function private.task_run_note(uuid, uuid, text, text) to crm_app;

create or replace function private.task_runs_moved_by_column(p_workspace uuid, p_column uuid)
returns table (task_id uuid, changes jsonb)
language plpgsql
security definer
set search_path = ''
as $$
begin
  if current_user not in ('crm_app', 'postgres') then
    raise exception 'forbidden' using errcode = '42501';
  end if;
  return query
  select e.entity_id, e.changes
  from crm.audit_events e
  where e.workspace_id = p_workspace
    and e.entity_type = 'task'
    and e.operation = 'remove_task_column'
    and e.changes -> 'before' ->> 'columnId' = p_column::text
    and e.created_at > now() - interval '5 minutes'
    and exists (
      select 1 from crm.assistant_conversations c
      join crm.ai_companion_jobs j on j.conversation_id = c.id and j.task_run and j.status in ('queued', 'running') and j.finished_at is null
      where c.task_id = e.entity_id
    );
end;
$$;

revoke all on function private.task_runs_moved_by_column(uuid, uuid) from public;
grant execute on function private.task_runs_moved_by_column(uuid, uuid) to crm_app;

reset lock_timeout;
