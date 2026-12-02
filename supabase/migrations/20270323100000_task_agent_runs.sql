set lock_timeout = '5s';

alter table crm.assistant_conversations add column if not exists task_id uuid;
alter table crm.assistant_conversations add column if not exists task_run_state text;
alter table crm.assistant_conversations add column if not exists task_run_job_id uuid;
alter table crm.assistant_conversations add column if not exists task_run_at timestamptz;
alter table crm.assistant_conversations add column if not exists task_pushed_job_id uuid;
alter table crm.assistant_conversations add column if not exists task_output_seen_id uuid;
alter table crm.assistant_conversations add column if not exists task_run_dismissed_job_id uuid;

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

create table if not exists crm.task_agent_runs (
  task_id uuid primary key references crm.tasks (id) on delete cascade,
  state text not null,
  changed_at timestamptz not null default now(),
  constraint task_agent_runs_state check (state in ('queued', 'working', 'needs_you', 'failed', 'offline', 'stopped', 'looks_done'))
);

alter table crm.task_agent_runs enable row level security;
alter table crm.task_agent_runs force row level security;

drop policy if exists task_agent_runs_select on crm.task_agent_runs;
create policy task_agent_runs_select on crm.task_agent_runs
  for select to authenticated, crm_agent
  using (task_id in (select t.id from crm.tasks t));

revoke all on crm.task_agent_runs from anon, authenticated, crm_agent;
grant select on crm.task_agent_runs to authenticated, crm_agent;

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
  else
    insert into crm.task_agent_runs (task_id, state, changed_at) values (v_task.id, v_state, now())
    on conflict (task_id) do update
      set state = excluded.state,
          changed_at = case when crm.task_agent_runs.state = excluded.state then crm.task_agent_runs.changed_at else excluded.changed_at end;
  end if;
end;
$$;

revoke all on function private.sync_task_agent_run(uuid) from public;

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
  perform private.sync_task_agent_run(new.conversation_id);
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
  perform 1 from crm.assistant_conversations where task_id = new.id order by id for update;
  update crm.assistant_conversations
  set task_run_dismissed_job_id = task_run_job_id
  where task_id = new.id and task_run_job_id is not null
    and task_run_dismissed_job_id is distinct from task_run_job_id;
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
  perform pg_advisory_xact_lock(hashtextextended('task-agent-run|' || new.id::text, 0));
  delete from crm.task_agent_runs where task_id = new.id;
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

create or replace function private.task_run_cards_changed()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if exists (
    select 1 from crm.assistant_conversations c
    where c.id = new.conversation_id and c.task_id is not null and c.task_run_job_id = new.companion_job_id
  ) then
    perform private.sync_task_agent_run(new.conversation_id);
  end if;
  return new;
end;
$$;

revoke all on function private.task_run_cards_changed() from public;

drop trigger if exists assistant_messages_task_run_cards on crm.assistant_messages;
create trigger assistant_messages_task_run_cards
  after insert or update of actions on crm.assistant_messages
  for each row
  when (new.companion_job_id is not null and new.actions is not null)
  execute function private.task_run_cards_changed();

create or replace function private.task_run_offer_changed()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_conversation uuid;
begin
  for v_conversation in select c.id from crm.assistant_conversations c where c.task_id = new.task_id loop
    perform private.sync_task_agent_run(v_conversation);
  end loop;
  return new;
end;
$$;

revoke all on function private.task_run_offer_changed() from public;

drop trigger if exists task_done_offers_task_run on crm.task_done_offers;
create trigger task_done_offers_task_run
  after insert or update of state on crm.task_done_offers
  for each row
  when (new.kind = 'agent')
  execute function private.task_run_offer_changed();

create or replace function private.dismiss_task_agent_run(p_task uuid, p_user uuid)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_conversation uuid;
begin
  select c.id into v_conversation
  from crm.assistant_conversations c
  join crm.tasks t on t.id = c.task_id and t.workspace_id = c.workspace_id
  where c.task_id = p_task and c.user_id = p_user
    and coalesce(t.owner_id, t.created_by_user_id) = p_user
    and c.task_run_state in ('failed', 'offline', 'stopped')
  for update of c;
  if v_conversation is null then
    return false;
  end if;
  update crm.assistant_conversations set task_run_dismissed_job_id = task_run_job_id where id = v_conversation;
  perform private.sync_task_agent_run(v_conversation);
  return true;
end;
$$;

revoke all on function private.dismiss_task_agent_run(uuid, uuid) from public;
grant execute on function private.dismiss_task_agent_run(uuid, uuid) to crm_app;

create or replace function private.expire_stale_task_runs()
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_count integer;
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
              and wcard ->> 'status' <> 'expired'
              and coalesce(wcard -> 'agent' ->> 'delivered', 'false') <> 'true'
          )
        )
      )
    returning j.id
  )
  select count(*)::int into v_count from ended;
  return v_count;
end;
$$;

revoke all on function private.expire_stale_task_runs() from public;
grant execute on function private.expire_stale_task_runs() to crm_app;

alter table crm.chat_reactions add column if not exists via_agent text;
alter table crm.chat_reactions add column if not exists via_agent_name text;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'chat_reactions_via_agent_check' and conrelid = 'crm.chat_reactions'::regclass) then
    alter table crm.chat_reactions add constraint chat_reactions_via_agent_check check (
      (via_agent is null and via_agent_name is null)
      or (via_agent = 'assistant' and via_agent_name is null)
      or (via_agent = 'token' and via_agent_name is not null and char_length(btrim(via_agent_name)) between 1 and 80)
    ) not valid;
  end if;
end;
$$;

alter table crm.chat_reactions validate constraint chat_reactions_via_agent_check;

drop function if exists private.chat_toggle_reaction(uuid, uuid, text, boolean);

create or replace function private.chat_toggle_reaction(p_user uuid, p_message uuid, p_emoji text, p_want boolean, p_via_agent text default null, p_via_agent_name text default null)
returns table (present boolean, changed boolean, conversation_id uuid, parent_id uuid, changed_at timestamptz)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_message crm.chat_messages;
  v_conversation crm.chat_conversations;
  v_had boolean;
  v_want boolean;
begin
  select m.* into v_message from crm.chat_messages m where m.id = p_message for no key update;
  if not found or v_message.kind = 'event' then
    raise exception 'Message not found.' using errcode = 'P0002';
  end if;
  select c.* into v_conversation from crm.chat_conversations c where c.id = v_message.conversation_id;
  if not found
    or (v_conversation.kind in ('room', 'dm', 'group_dm') and not exists (
      select 1 from crm.chat_members cm where cm.conversation_id = v_conversation.id and cm.user_id = p_user
    ))
    or (v_conversation.kind not in ('room', 'dm', 'group_dm') and not private.chat_subject_open_to(v_conversation.id, p_user)) then
    raise exception 'Message not found.' using errcode = 'P0002';
  end if;
  if v_conversation.archived_at is not null then
    raise exception 'This room is archived.' using errcode = '22023';
  end if;
  if v_message.deleted_at is not null then
    raise exception 'That message was deleted.' using errcode = '22023';
  end if;

  v_had := exists (select 1 from crm.chat_reactions r where r.message_id = p_message and r.user_id = p_user and r.emoji = p_emoji);
  v_want := coalesce(p_want, not v_had);
  if v_want = v_had then
    return query select v_had, false, v_message.conversation_id, v_message.parent_id, clock_timestamp();
    return;
  end if;
  if v_want then
    if not exists (select 1 from crm.chat_reactions r where r.message_id = p_message and r.emoji = p_emoji)
      and (select count(distinct r.emoji) from crm.chat_reactions r where r.message_id = p_message) >= 20 then
      raise exception 'A message can have up to 20 different reactions.' using errcode = '22023';
    end if;
    insert into crm.chat_reactions (message_id, user_id, emoji, via_agent, via_agent_name)
    values (p_message, p_user, p_emoji, p_via_agent, case when p_via_agent = 'token' then left(btrim(p_via_agent_name), 80) end);
  else
    delete from crm.chat_reactions r where r.message_id = p_message and r.user_id = p_user and r.emoji = p_emoji;
  end if;

  return query select v_want, true, v_message.conversation_id, v_message.parent_id, clock_timestamp();
end;
$$;

revoke all on function private.chat_toggle_reaction(uuid, uuid, text, boolean, text, text) from public;
grant execute on function private.chat_toggle_reaction(uuid, uuid, text, boolean, text, text) to crm_app;

reset lock_timeout;

create unique index concurrently if not exists assistant_conversations_task_run_idx on crm.assistant_conversations (task_id, user_id, workspace_id) where task_id is not null;
