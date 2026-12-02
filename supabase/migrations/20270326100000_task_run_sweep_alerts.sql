create or replace function private.end_stale_task_runs()
returns table (user_id uuid, workspace_id uuid, conversation_id uuid)
language plpgsql
security definer
set search_path = ''
as $$
#variable_conflict use_column
begin
  perform 1 from crm.assistant_conversations c
  where c.id in (
    select j.conversation_id from crm.ai_companion_jobs j
    where j.task_run and j.finished_at is null and j.status in ('queued', 'running')
      and (
        (j.status = 'queued' and j.created_at < now() - interval '24 hours')
        or (j.status = 'running' and j.updated_at < now() - interval '3 minutes')
      )
  )
  order by c.id
  for update;
  return query
  with ended as (
    update crm.ai_companion_jobs j
    set status = 'cancelled', finished_at = now(),
      end_reason = case when j.status = 'queued' then 'expired' else 'lost' end
    where j.task_run
      and j.finished_at is null
      and (
        (j.status = 'queued' and j.created_at < now() - interval '24 hours')
        or (
          j.status = 'running'
          and j.updated_at < now() - interval '3 minutes'
          and not exists (
            select 1 from crm.assistant_messages wm, jsonb_array_elements(wm.actions) wcard
            where wm.companion_job_id = j.id and wm.actions is not null
              and wcard -> 'agent' ->> 'jobId' = j.id::text
              and wcard ->> 'status' = 'pending'
              and coalesce(wcard -> 'agent' ->> 'delivered', 'false') <> 'true'
          )
        )
      )
    returning j.user_id, j.workspace_id, j.conversation_id
  )
  select e.user_id, e.workspace_id, e.conversation_id from ended e;
end;
$$;

revoke all on function private.end_stale_task_runs() from public;
grant execute on function private.end_stale_task_runs() to crm_app;

create or replace function private.expire_stale_task_runs()
returns integer
language sql
security definer
set search_path = ''
as $$
  select count(*)::int from private.end_stale_task_runs();
$$;

revoke all on function private.expire_stale_task_runs() from public;
grant execute on function private.expire_stale_task_runs() to crm_app;
