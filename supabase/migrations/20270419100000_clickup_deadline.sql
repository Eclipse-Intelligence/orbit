create or replace function private.clickup_push_queue(p_workspace uuid, p_limit integer)
returns setof uuid
language sql
stable
security definer
set search_path = ''
as $$
  select t.id from crm.tasks t
  where t.workspace_id = p_workspace and t.archived_at is null and t.clickup_list_id is not null
    and exists (
      select 1 from crm.workspace_members m
      where m.workspace_id = t.workspace_id and m.user_id in (t.owner_id, t.created_by_user_id)
    )
    and (
      t.clickup_task_id is null
      or t.title is distinct from t.clickup_sync ->> 'title'
      or coalesce(t.deadline::timestamp at time zone 'Europe/London', t.due_at) is distinct from (t.clickup_sync ->> 'dueAt')::timestamptz
      or (t.clickup_sync ? 'dueHasTime' and (t.due_has_time and t.deadline is null) is distinct from (t.clickup_sync ->> 'dueHasTime')::boolean)
      or (t.completed_at is not null) is distinct from (t.clickup_sync ->> 'done')::boolean
    )
  order by t.clickup_synced_at asc nulls first, t.updated_at asc
  limit p_limit;
$$;

revoke all on function private.clickup_push_queue(uuid, integer) from public;
grant execute on function private.clickup_push_queue(uuid, integer) to crm_app;
