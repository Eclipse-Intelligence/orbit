set lock_timeout = '5s';

create table if not exists crm.task_run_history (
  job_id uuid primary key,
  conversation_id uuid not null references crm.assistant_conversations (id) on delete cascade,
  task_id uuid not null references crm.tasks (id) on delete cascade,
  workspace_id uuid not null,
  user_id uuid not null references crm.profiles (id) on delete cascade,
  model text,
  started_via text not null default 'panel',
  started_at timestamptz not null default now(),
  ended_at timestamptz,
  outcome text,
  error text,
  constraint task_run_history_via check (started_via in ('panel', 'discussion', 'assistant', 'mcp', 'repeats', 'carried_on')),
  constraint task_run_history_outcome check (outcome is null or outcome in ('done', 'failed', 'stopped', 'expired', 'lost')),
  constraint task_run_history_error check (error is null or char_length(error) <= 1000)
);

create index if not exists task_run_history_task_idx on crm.task_run_history (task_id, user_id, started_at desc);

alter table crm.task_run_history enable row level security;
alter table crm.task_run_history force row level security;

drop policy if exists task_run_history_owner on crm.task_run_history;
create policy task_run_history_owner on crm.task_run_history
  for select to authenticated
  using (
    user_id = (select private.session_user_id())
    and workspace_id in (select private.user_workspace_ids())
  );

revoke all on crm.task_run_history from anon, authenticated, crm_agent;
grant select on crm.task_run_history to authenticated;

create or replace function private.task_run_history_follows_job()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_via text;
  v_outcome text;
begin
  if not new.task_run then
    return new;
  end if;
  if tg_op = 'INSERT' then
    v_via := coalesce(nullif(current_setting('orbit.task_run_via', true), ''), 'panel');
    if v_via not in ('panel', 'discussion', 'assistant', 'mcp', 'repeats', 'carried_on') then
      v_via := 'panel';
    end if;
    insert into crm.task_run_history (job_id, conversation_id, task_id, workspace_id, user_id, model, started_via, started_at)
    select new.id, c.id, c.task_id, new.workspace_id, new.user_id, c.model, v_via, new.created_at
    from crm.assistant_conversations c
    where c.id = new.conversation_id and c.task_id is not null
    on conflict (job_id) do nothing;
    return new;
  end if;
  v_outcome := case new.status
    when 'done' then 'done'
    when 'failed' then 'failed'
    when 'cancelled' then coalesce(new.end_reason, 'stopped')
  end;
  if v_outcome is null then
    return new;
  end if;
  update crm.task_run_history h
  set ended_at = coalesce(new.finished_at, now()),
      outcome = v_outcome,
      error = case when new.status = 'failed' then left(nullif(btrim(coalesce(new.error, '')), ''), 1000) end
  where h.job_id = new.id
    and (h.ended_at is null or h.outcome is distinct from v_outcome);
  return new;
end;
$$;

revoke all on function private.task_run_history_follows_job() from public;

drop trigger if exists ai_companion_jobs_task_run_history on crm.ai_companion_jobs;
create trigger ai_companion_jobs_task_run_history
  after insert or update of status, end_reason on crm.ai_companion_jobs
  for each row
  execute function private.task_run_history_follows_job();

insert into crm.task_run_history (job_id, conversation_id, task_id, workspace_id, user_id, model, started_at, ended_at, outcome, error)
select j.id, c.id, c.task_id, j.workspace_id, j.user_id, c.model, j.created_at,
  case when j.status in ('done', 'failed', 'cancelled') then coalesce(j.finished_at, j.updated_at) end,
  case j.status when 'done' then 'done' when 'failed' then 'failed' when 'cancelled' then coalesce(j.end_reason, 'stopped') end,
  case when j.status = 'failed' then left(nullif(btrim(coalesce(j.error, '')), ''), 1000) end
from crm.ai_companion_jobs j
join crm.assistant_conversations c on c.id = j.conversation_id
where j.task_run and c.task_id is not null
  and exists (select 1 from crm.profiles p where p.id = j.user_id)
on conflict (job_id) do nothing;

create table if not exists crm.task_series_agent (
  series_id uuid not null references crm.task_series (id) on delete cascade,
  user_id uuid not null references crm.profiles (id) on delete cascade,
  created_at timestamptz not null default now(),
  primary key (series_id, user_id)
);

alter table crm.task_series_agent enable row level security;
alter table crm.task_series_agent force row level security;

drop policy if exists task_series_agent_owner on crm.task_series_agent;
create policy task_series_agent_owner on crm.task_series_agent
  for all to authenticated
  using (user_id = (select private.session_user_id()))
  with check (
    user_id = (select private.session_user_id())
    and exists (
      select 1 from crm.task_series s
      where s.id = task_series_agent.series_id
        and s.workspace_id in (select private.user_workspace_ids())
        and coalesce(s.owner_id, s.created_by_user_id) = (select private.session_user_id())
    )
  );

revoke all on crm.task_series_agent from anon, authenticated, crm_agent;
grant select, insert, delete on crm.task_series_agent to authenticated;

create or replace function private.series_agent_handover(p_task uuid)
returns table (user_id uuid, workspace_id uuid)
language sql
stable
security definer
set search_path = ''
as $$
  with recursive target as (
    select t.id, t.workspace_id, t.series_id, coalesce(t.owner_id, t.created_by_user_id) as run_owner
    from crm.tasks t
    join crm.task_series s on s.id = t.series_id
    where t.id = p_task
      and t.completed_at is null
      and t.archived_at is null
      and s.current_task_id = t.id
      and s.ended_at is null
      and s.archived_at is null
  ),
  chain as (
    select s.id, s.split_from_id, 1 as depth from crm.task_series s join target on s.id = target.series_id
    union all
    select s.id, s.split_from_id, chain.depth + 1 from crm.task_series s join chain on s.id = chain.split_from_id
    where chain.depth < 100
  )
  select target.run_owner, target.workspace_id
  from target
  where target.run_owner is not null
    and exists (select 1 from crm.workspace_members m where m.workspace_id = target.workspace_id and m.user_id = target.run_owner)
    and exists (select 1 from crm.task_series_agent a where a.series_id in (select chain.id from chain) and a.user_id = target.run_owner);
$$;

revoke all on function private.series_agent_handover(uuid) from public;
grant execute on function private.series_agent_handover(uuid) to crm_app;

create or replace function private.series_agent_chain(p_series uuid)
returns table (series_id uuid, above boolean)
language sql
stable
security definer
set search_path = ''
as $$
  with recursive up as (
    select s.id, s.split_from_id, 1 as depth from crm.task_series s where s.id = p_series
    union all
    select s.id, s.split_from_id, up.depth + 1 from crm.task_series s join up on s.id = up.split_from_id
    where up.depth < 100
  ),
  root as (
    select up.id from up order by up.depth desc limit 1
  ),
  down as (
    select s.id, 1 as depth from crm.task_series s join root on s.id = root.id
    union all
    select s.id, down.depth + 1 from crm.task_series s join down on s.split_from_id = down.id
    where down.depth < 100
  )
  select distinct down.id, down.id in (select up.id from up)
  from down;
$$;

revoke all on function private.series_agent_chain(uuid) from public;
grant execute on function private.series_agent_chain(uuid) to crm_app;
