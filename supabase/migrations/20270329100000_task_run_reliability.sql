set lock_timeout = '5s';

alter table crm.ai_companion_jobs add column if not exists requeued_at timestamptz;
alter table crm.ai_companion_jobs add column if not exists queued_at timestamptz;

grant update (requeued_at, queued_at) on crm.ai_companion_jobs to authenticated;

create table if not exists crm.task_run_settings (
  user_id uuid primary key references crm.profiles (id) on delete cascade,
  model text,
  reasoning text,
  rules jsonb not null default '[]'::jsonb,
  updated_at timestamptz not null default now(),
  constraint task_run_settings_model check (model is null or char_length(model) between 1 and 120),
  constraint task_run_settings_reasoning check (reasoning is null or reasoning in ('low', 'medium', 'high', 'xhigh', 'max')),
  constraint task_run_settings_rules_array check (jsonb_typeof(rules) = 'array' and jsonb_array_length(rules) <= 500)
);

alter table crm.task_run_settings enable row level security;
alter table crm.task_run_settings force row level security;

drop policy if exists task_run_settings_owner on crm.task_run_settings;
create policy task_run_settings_owner on crm.task_run_settings
  for all to authenticated
  using (user_id = (select private.session_user_id()))
  with check (user_id = (select private.session_user_id()));

revoke all on crm.task_run_settings from anon, authenticated, crm_agent;
grant select, insert on crm.task_run_settings to authenticated;
grant update (model, reasoning, rules, updated_at) on crm.task_run_settings to authenticated;

insert into crm.task_run_settings (user_id, rules)
select units.user_id, jsonb_agg(distinct units.unit)
from (
  select c.user_id, jsonb_build_object('type', 'addRules', 'rules', jsonb_build_array(rule.value), 'behavior', 'allow') as unit
  from crm.assistant_conversations c
  cross join lateral jsonb_array_elements(c.agent_rules) grant_entry
  cross join lateral jsonb_array_elements(case when jsonb_typeof(grant_entry.value -> 'rules') = 'array' then grant_entry.value -> 'rules' else '[]'::jsonb end) rule
  where c.task_id is not null and grant_entry.value ->> 'type' = 'addRules' and jsonb_typeof(rule.value -> 'toolName') = 'string'
  union all
  select c.user_id, jsonb_build_object('type', 'addDirectories', 'directories', jsonb_build_array(directory.value))
  from crm.assistant_conversations c
  cross join lateral jsonb_array_elements(c.agent_rules) grant_entry
  cross join lateral jsonb_array_elements(case when jsonb_typeof(grant_entry.value -> 'directories') = 'array' then grant_entry.value -> 'directories' else '[]'::jsonb end) directory
  where c.task_id is not null and grant_entry.value ->> 'type' = 'addDirectories' and jsonb_typeof(directory.value) = 'string'
  union all
  select c.user_id, jsonb_build_object('type', 'setMode', 'mode', 'acceptEdits')
  from crm.assistant_conversations c
  cross join lateral jsonb_array_elements(c.agent_rules) grant_entry
  where c.task_id is not null and grant_entry.value ->> 'type' = 'setMode' and grant_entry.value ->> 'mode' = 'acceptEdits'
) units
where exists (select 1 from crm.profiles p where p.id = units.user_id)
group by units.user_id
having count(distinct units.unit) <= 500
on conflict (user_id) do nothing;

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
        (j.status = 'queued' and coalesce(j.queued_at, j.created_at) < now() - interval '24 hours')
        or (j.status = 'running' and j.updated_at < now() - interval '3 minutes')
      )
  )
  order by c.id
  for update;
  update crm.ai_companion_jobs j
  set queued_at = now()
  where j.id in (
    select w.id from crm.ai_companion_jobs w
    where w.task_run and w.status = 'queued'
      and coalesce(w.queued_at, w.created_at) < now() - interval '1 hour'
      and (
        select count(*) from crm.ai_companion_jobs r
        where r.user_id = w.user_id and r.task_run and r.status = 'running' and r.finished_at is null
      ) >= 3
    order by w.id
    for update skip locked
  );
  update crm.ai_companion_jobs j
  set status = 'queued', requeued_at = now(), queued_at = now(), post_seq = 0, draft = null
  where j.task_run
    and j.finished_at is null
    and j.status = 'running'
    and j.updated_at < now() - interval '3 minutes'
    and not exists (
      select 1 from crm.assistant_messages wm, jsonb_array_elements(wm.actions) wcard
      where wm.companion_job_id = j.id and wm.actions is not null
        and wcard -> 'agent' ->> 'jobId' = j.id::text
        and wcard ->> 'status' = 'pending'
    );
  return query
  with ended as (
    update crm.ai_companion_jobs j
    set status = 'cancelled', finished_at = now(),
      end_reason = case when j.claimed_at is null then 'expired' else 'lost' end
    where j.task_run
      and j.finished_at is null
      and j.status = 'queued'
      and coalesce(j.queued_at, j.created_at) < now() - interval '24 hours'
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
