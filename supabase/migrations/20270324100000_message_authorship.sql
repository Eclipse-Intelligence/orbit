set lock_timeout = '5s';

alter table crm.chat_messages add column if not exists via_agent text;
alter table crm.chat_messages add column if not exists via_agent_name text;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'chat_messages_via_agent_check' and conrelid = 'crm.chat_messages'::regclass) then
    alter table crm.chat_messages add constraint chat_messages_via_agent_check check (
      (via_agent is null and via_agent_name is null)
      or (
        via_agent in ('assistant', 'token')
        and author_user_id is not null
        and hook is null
        and via_workflow_id is null
        and via_workflow_name is null
        and (
          (via_agent = 'assistant' and via_agent_name is null)
          or (via_agent = 'token' and via_agent_name is not null and char_length(btrim(via_agent_name)) between 1 and 80)
        )
      )
    ) not valid;
  end if;
end;
$$;

alter table crm.chat_messages validate constraint chat_messages_via_agent_check;

grant insert (via_agent, via_agent_name) on crm.chat_messages to authenticated;

alter table crm.audit_events add column if not exists actor_token_name text;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'audit_events_actor_token_name_check' and conrelid = 'crm.audit_events'::regclass) then
    alter table crm.audit_events add constraint audit_events_actor_token_name_check check (
      actor_token_name is null or (actor_type = 'user' and char_length(btrim(actor_token_name)) between 1 and 80)
    ) not valid;
  end if;
end;
$$;

alter table crm.audit_events validate constraint audit_events_actor_token_name_check;

alter table crm.task_checklist_items add column if not exists done_by_agent_kind text;
alter table crm.task_checklist_items add column if not exists done_by_agent_name text;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'task_checklist_items_done_by_agent_kind_check' and conrelid = 'crm.task_checklist_items'::regclass) then
    alter table crm.task_checklist_items add constraint task_checklist_items_done_by_agent_kind_check check (
      (done_by_agent_kind is null and done_by_agent_name is null)
      or (
        done_by_agent
        and done_by_agent_kind in ('assistant', 'token', 'agent')
        and (done_by_agent_name is null or char_length(btrim(done_by_agent_name)) between 1 and 120)
      )
    ) not valid;
  end if;
end;
$$;

alter table crm.task_checklist_items validate constraint task_checklist_items_done_by_agent_kind_check;

grant update (done_by_agent_kind, done_by_agent_name) on crm.task_checklist_items to authenticated, crm_agent;

with calls as (
  select a.user_id, a.tool_call_id as call_id
  from crm.assistant_messages a
  where a.role = 'tool' and a.tool_call_id is not null
    and regexp_replace(coalesce(a.tool_name, ''), '^mcp__orbit__', '') in ('post_task_discussion', 'team_chat')
  union
  select a.user_id, call.item->>'id'
  from crm.assistant_messages a
  cross join lateral jsonb_array_elements(a.tool_calls) as call(item)
  where a.role = 'assistant' and a.tool_calls is not null
    and regexp_replace(coalesce(call.item->'function'->>'name', ''), '^mcp__orbit__', '') in ('post_task_discussion', 'team_chat')
    and call.item->>'id' is not null
  union
  select a.user_id, card.call_id
  from crm.assistant_messages a
  cross join lateral jsonb_array_elements(a.actions) as action(item)
  cross join lateral (values (action.item->>'id'), (action.item->'agent'->>'callId')) as card(call_id)
  where a.actions is not null
    and regexp_replace(coalesce(action.item->>'name', ''), '^mcp__orbit__', '') in ('post_task_discussion', 'team_chat')
    and card.call_id is not null
),
keys as (
  select distinct c.user_id, h.hex
  from calls c
  cross join lateral (select encode(sha256(convert_to('orbit-assistant:' || c.call_id, 'UTF8')), 'hex') as hex) h
),
keyed as (
  select m.id
  from crm.chat_messages m
  join keys k on k.user_id = m.author_user_id
    and m.client_key = substr(k.hex, 1, 8) || '-' || substr(k.hex, 9, 4) || '-4' || substr(k.hex, 14, 3) || '-a' || substr(k.hex, 18, 3) || '-' || substr(k.hex, 21, 12)
),
reported as (
  select m.id
  from crm.chat_messages m
  where exists (
    select 1 from crm.assistant_messages a
    where a.user_id = m.author_user_id and a.role = 'tool'
      and regexp_replace(coalesce(a.tool_name, ''), '^mcp__orbit__', '') in ('post_task_discussion', 'team_chat')
      and position(('"message":{"id":"' || m.id::text || '"') in a.content) > 0
  )
)
update crm.chat_messages m
set via_agent = 'assistant'
where m.via_agent is null
  and m.kind = 'message'
  and m.author_user_id is not null
  and m.hook is null
  and m.via_workflow_id is null
  and m.via_workflow_name is null
  and m.id in (select id from keyed union select id from reported);

reset lock_timeout;
