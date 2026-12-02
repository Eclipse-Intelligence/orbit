set lock_timeout = '5s';

alter table crm.assistant_conversations add column if not exists task_id uuid;
alter table crm.assistant_conversations add column if not exists task_run_state text;
alter table crm.assistant_conversations add column if not exists task_run_job_id uuid;
alter table crm.assistant_conversations add column if not exists task_run_at timestamptz;
alter table crm.assistant_conversations add column if not exists task_pushed_job_id uuid;
alter table crm.assistant_conversations add column if not exists task_output_seen_id uuid;

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'assistant_conversations_task_fk' and conrelid = 'crm.assistant_conversations'::regclass
  ) then
    alter table crm.assistant_conversations
      add constraint assistant_conversations_task_fk foreign key (task_id) references crm.tasks (id) on delete cascade not valid;
  end if;
  if not exists (
    select 1 from pg_constraint
    where conname = 'assistant_conversations_task_run_state' and conrelid = 'crm.assistant_conversations'::regclass
  ) then
    alter table crm.assistant_conversations
      add constraint assistant_conversations_task_run_state
      check (task_run_state is null or task_run_state in ('queued', 'running', 'done', 'failed', 'offline', 'stopped')) not valid;
  end if;
end;
$$;

alter table crm.assistant_conversations validate constraint assistant_conversations_task_fk;
alter table crm.assistant_conversations validate constraint assistant_conversations_task_run_state;

grant update (task_pushed_job_id, task_output_seen_id) on crm.assistant_conversations to authenticated;

alter table crm.ai_companion_jobs add column if not exists end_reason text;
alter table crm.ai_companion_jobs add column if not exists task_run boolean not null default false;

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'ai_companion_jobs_end_reason' and conrelid = 'crm.ai_companion_jobs'::regclass
  ) then
    alter table crm.ai_companion_jobs
      add constraint ai_companion_jobs_end_reason check (end_reason is null or end_reason in ('stopped', 'expired', 'lost')) not valid;
  end if;
end;
$$;

alter table crm.ai_companion_jobs validate constraint ai_companion_jobs_end_reason;

grant update (end_reason) on crm.ai_companion_jobs to authenticated;

alter table crm.task_done_offers alter column activity_id drop not null;
alter table crm.task_done_offers drop constraint if exists task_done_offers_kind;
alter table crm.task_done_offers add constraint task_done_offers_kind check (kind in ('email', 'call', 'meeting', 'agent'));
alter table crm.task_done_offers drop constraint if exists task_done_offers_activity_for_kind;
alter table crm.task_done_offers add constraint task_done_offers_activity_for_kind check ((kind = 'agent') = (activity_id is null));

create or replace function private.task_run_state_follows_job()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_state text;
begin
  if not new.task_run then
    return new;
  end if;
  v_state := case
    when new.status = 'cancelled' and new.end_reason in ('expired', 'lost') then 'offline'
    when new.status = 'cancelled' then 'stopped'
    else new.status
  end;
  update crm.assistant_conversations c
  set task_run_state = v_state, task_run_job_id = new.id, task_run_at = now()
  where c.id = new.conversation_id
    and c.task_id is not null
    and (tg_op = 'INSERT' or c.task_run_job_id is null or c.task_run_job_id = new.id)
    and (c.task_run_job_id is distinct from new.id or c.task_run_state is distinct from v_state);
  return new;
end;
$$;

revoke all on function private.task_run_state_follows_job() from public;

drop trigger if exists ai_companion_jobs_task_run_state on crm.ai_companion_jobs;
create trigger ai_companion_jobs_task_run_state
  after insert or update of status, end_reason on crm.ai_companion_jobs
  for each row
  execute function private.task_run_state_follows_job();

create or replace function private.stop_task_agent_runs()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  with stopped as (
    update crm.ai_companion_jobs j
    set status = 'cancelled', finished_at = now(), end_reason = 'stopped'
    from crm.assistant_conversations c
    where c.task_id = new.id
      and j.conversation_id = c.id
      and j.status in ('queued', 'running')
      and j.finished_at is null
    returning j.id
  )
  update crm.assistant_messages m
  set actions = (
    select jsonb_agg(
      case when card ? 'agent' and card ->> 'status' = 'pending' and card -> 'agent' ->> 'jobId' in (select s.id::text from stopped s)
        then card || jsonb_build_object('status', 'expired', 'result', 'Expired. Ask again.')
        else card end
      order by position)
    from jsonb_array_elements(m.actions) with ordinality as entry(card, position)
  )
  where m.companion_job_id in (select s.id from stopped s)
    and m.actions @> '[{"status":"pending"}]'::jsonb;
  update crm.task_done_offers
  set state = 'dismissed', decided_at = now()
  where task_id = new.id and kind = 'agent' and state = 'offered';
  return new;
end;
$$;

revoke all on function private.stop_task_agent_runs() from public;

drop trigger if exists tasks_stop_agent_runs on crm.tasks;
create trigger tasks_stop_agent_runs
  after update of owner_id, created_by_user_id, archived_at, completed_at, workspace_id on crm.tasks
  for each row
  when (
    coalesce(old.owner_id, old.created_by_user_id) is distinct from coalesce(new.owner_id, new.created_by_user_id)
    or (old.archived_at is null and new.archived_at is not null)
    or (old.completed_at is null and new.completed_at is not null)
    or old.workspace_id is distinct from new.workspace_id
  )
  execute function private.stop_task_agent_runs();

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

reset lock_timeout;

create unique index concurrently if not exists assistant_conversations_task_run_idx on crm.assistant_conversations (task_id, user_id, workspace_id) where task_id is not null;
