set lock_timeout = '3s';

create table if not exists crm.mcp_servers (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references crm.workspaces (id) on delete cascade,
  user_id uuid not null references crm.profiles (id) on delete cascade,
  name text not null,
  url text not null,
  token_cipher text,
  token_hint text,
  status text not null default 'connected',
  last_error text,
  checked_at timestamptz,
  tools jsonb not null default '[]'::jsonb,
  tool_modes jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint mcp_servers_name_length check (char_length(btrim(name)) between 1 and 40),
  constraint mcp_servers_url_length check (char_length(url) between 1 and 2000),
  constraint mcp_servers_status check (status in ('connected', 'error')),
  constraint mcp_servers_hint_length check (token_hint is null or char_length(token_hint) <= 12),
  constraint mcp_servers_tools_array check (jsonb_typeof(tools) = 'array'),
  constraint mcp_servers_modes_object check (jsonb_typeof(tool_modes) = 'object')
);

create unique index if not exists mcp_servers_user_name on crm.mcp_servers (user_id, lower(btrim(name)));

drop trigger if exists mcp_servers_set_updated_at on crm.mcp_servers;
create trigger mcp_servers_set_updated_at
  before update on crm.mcp_servers
  for each row execute function private.set_updated_at();

alter table crm.mcp_servers enable row level security;
alter table crm.mcp_servers force row level security;

drop policy if exists mcp_servers_owner on crm.mcp_servers;
create policy mcp_servers_owner on crm.mcp_servers
  for all to authenticated
  using (user_id = (select private.session_user_id()) and workspace_id in (select private.user_workspace_ids()))
  with check (user_id = (select private.session_user_id()) and workspace_id in (select private.user_workspace_ids()));

revoke all on crm.mcp_servers from anon, authenticated, crm_agent;
grant select, insert, update, delete on crm.mcp_servers to authenticated;

create or replace function private.move_personal_rows(p_user uuid, p_from uuid, p_to uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_table text;
begin
  update crm.mailbox_connections c set workspace_id = p_to
  where c.workspace_id = p_from and c.user_id = p_user
    and not exists (
      select 1 from crm.mailbox_connections t
      where t.workspace_id = p_to and t.user_id = p_user and t.provider = c.provider
    );
  update crm.mailbox_connections
    set status = 'disconnected', refresh_token = null, access_token = null, access_token_expires_at = null
    where workspace_id = p_from and user_id = p_user;

  update crm.email_signatures s set workspace_id = p_to
  where s.workspace_id = p_from and s.user_id = p_user
    and not exists (
      select 1 from crm.email_signatures t
      where t.workspace_id = p_to and t.user_id = p_user and t.sender_email = s.sender_email
    );
  update crm.mail_preferences s set workspace_id = p_to
  where s.workspace_id = p_from and s.user_id = p_user
    and not exists (select 1 from crm.mail_preferences t where t.workspace_id = p_to and t.user_id = p_user);
  update crm.hidden_attendees s set workspace_id = p_to
  where s.workspace_id = p_from and s.user_id = p_user
    and not exists (
      select 1 from crm.hidden_attendees t where t.workspace_id = p_to and t.user_id = p_user and t.email = s.email
    );
  update crm.pages s set workspace_id = p_to
  where s.workspace_id = p_from and s.user_id = p_user and s.kind = 'daily'
    and not exists (
      select 1 from crm.pages t
      where t.workspace_id = p_to and t.user_id = p_user and t.kind = 'daily' and t.daily_date = s.daily_date
    );
  foreach v_table in array array['page_versions', 'page_tags', 'page_links', 'page_comments', 'page_watchers']
  loop
    execute format(
      'update crm.%I c set workspace_id = p.workspace_id
       from crm.pages p
       where p.id = c.page_id and p.user_id = $1 and p.kind = ''daily'' and p.workspace_id = $2 and c.workspace_id = $3',
      v_table
    ) using p_user, p_to, p_from;
  end loop;
  update crm.integration_state set workspace_id = p_to
  where workspace_id = p_from and user_id = p_user and connection_id is not null;

  delete from crm.booking_pages s
  where s.workspace_id = p_from and s.user_id = p_user
    and exists (select 1 from crm.booking_pages t where t.workspace_id = p_to and t.user_id = p_user);
  delete from crm.personal_context_workspaces where workspace_id = p_from and user_id = p_user;
  if to_regclass('crm.mail_sender_relevance') is not null then
    execute 'delete from crm.mail_sender_relevance where workspace_id = $1 and user_id = $2' using p_from, p_user;
  end if;
  if to_regclass('crm.mail_thread_relevance') is not null then
    execute 'delete from crm.mail_thread_relevance where workspace_id = $1 and user_id = $2' using p_from, p_user;
  end if;

  foreach v_table in array array[
    'calendar_accounts', 'mail_sources', 'mail_folders', 'mail_messages', 'mail_drafts', 'mail_prepared',
    'mail_reminders', 'mail_summaries', 'mail_unsubscribes', 'send_identities', 'mail_attachment_texts',
    'mail_deferral_checks', 'mail_pitch_failures', 'calendars', 'calendar_events', 'calendar_event_notes',
    'calendar_event_links', 'mail_sender_rules', 'mail_subscriptions', 'mail_viewer_addresses', 'mail_tracking',
    'mail_opens', 'email_attachments', 'ai_accounts', 'ai_companions', 'ai_companion_pairings', 'push_subscriptions',
    'push_log', 'booking_pages', 'mail_domain_rules', 'mail_thread_routes', 'capture_dismissals'
  ]
  loop
    execute format('update crm.%I set workspace_id = $1 where workspace_id = $2 and user_id = $3', v_table)
      using p_to, p_from, p_user;
  end loop;

  delete from crm.mail_address_homes where workspace_id = p_from and user_id = p_user;
  update crm.granola_keys set workspace_id = p_to where workspace_id = p_from and user_id = p_user;
  update crm.recall_keys set workspace_id = p_to where workspace_id = p_from and user_id = p_user;
  update crm.mcp_servers set workspace_id = p_to where workspace_id = p_from and user_id = p_user;
  delete from crm.readwise_documents where workspace_id = p_from and user_id = p_user;
  update crm.readwise_keys
    set workspace_id = p_to, updated_after = null, full_sync_at = null, scan_cursor = null, scan_since = null,
      scan_started_at = null, scan_full = false, list_cursor = null, list_full = false, list_done = false, sync_started_at = null
    where workspace_id = p_from and user_id = p_user;
  delete from crm.mail_domain_rules where user_id = p_user and workspace_ids <@ array[p_from];
  update crm.mail_domain_rules set workspace_ids = array_remove(workspace_ids, p_from)
    where user_id = p_user and p_from = any(workspace_ids);
  update crm.mail_thread_routes set filed_in = nullif(array_remove(filed_in, p_from), '{}')
    where user_id = p_user and p_from = any(filed_in);
  update crm.mail_thread_routes set capture_workspace_id = null
    where user_id = p_user and capture_workspace_id = p_from;
end;
$$;

revoke all on function private.move_personal_rows(uuid, uuid, uuid) from public;

create or replace function private.team_remove_records(
  p_workspace uuid,
  p_actor uuid,
  p_user uuid,
  p_source text default null,
  p_operation text default 'remove_member',
  p_source_url text default null
)
returns table (record_kind text, record_id uuid)
language plpgsql
security definer
set search_path = ''
as $$
declare
  actor_role text := private.team_role(p_workspace, p_actor);
  target_role text := private.team_role(p_workspace, p_user);
  next_home uuid;
  handed jsonb := '[]'::jsonb;
  owner_only jsonb := jsonb_build_object('ownerId', p_user);
  owner_now jsonb := jsonb_build_object('ownerId', p_actor);
  cleared_senders jsonb := '[]'::jsonb;
begin
  if coalesce(actor_role, '') not in ('owner', 'admin') then
    raise exception 'Only the owner or an admin can remove people.' using errcode = '42501';
  end if;
  if target_role is null then
    raise exception 'They are not in this workspace.' using errcode = '22023';
  end if;
  if target_role = 'owner' then
    raise exception 'The owner can''t be removed.' using errcode = '42501';
  end if;
  if p_user = p_actor then
    raise exception 'You can''t remove yourself.' using errcode = '42501';
  end if;
  if target_role = 'admin' and actor_role <> 'owner' then
    raise exception 'Only the owner can remove an admin.' using errcode = '42501';
  end if;
  select m.workspace_id into next_home
  from crm.workspace_members m
  where m.user_id = p_user and m.workspace_id <> p_workspace
  order by m.created_at, m.workspace_id
  limit 1;

  with moved as (
    update crm.companies c set owner_id = p_actor
    where c.workspace_id = p_workspace and c.owner_id = p_user
    returning c.id
  )
  select handed || coalesce(jsonb_agg(jsonb_build_object('kind', 'company', 'id', moved.id, 'changes', private.handover_changes(owner_only, owner_now, array['ownerId']))), '[]'::jsonb)
  into handed from moved;

  with moved as (
    update crm.contacts c set owner_id = p_actor
    where c.workspace_id = p_workspace and c.owner_id = p_user
    returning c.id
  )
  select handed || coalesce(jsonb_agg(jsonb_build_object('kind', 'contact', 'id', moved.id, 'changes', private.handover_changes(owner_only, owner_now, array['ownerId']))), '[]'::jsonb)
  into handed from moved;

  with moved as (
    update crm.opportunities o set owner_id = p_actor
    where o.workspace_id = p_workspace and o.owner_id = p_user
    returning o.id
  )
  select handed || coalesce(jsonb_agg(jsonb_build_object('kind', 'opportunity', 'id', moved.id, 'changes', private.handover_changes(owner_only, owner_now, array['ownerId']))), '[]'::jsonb)
  into handed from moved;

  with prior as (
    select t.id, t.owner_id, t.due_at, t.due_has_time, t.scheduled_by, t.remind_minutes
    from crm.tasks t
    where t.workspace_id = p_workspace
      and (t.owner_id = p_user or (t.owner_id is null and t.created_by_user_id = p_user))
    for update
  ),
  moved as (
    update crm.tasks t
      set owner_id = p_actor,
          due_at = case
            when t.due_has_time and t.due_at is not null
            then date_trunc('day', t.due_at at time zone 'Europe/London') at time zone 'Europe/London'
            else t.due_at
          end,
          scheduled_by = case when t.due_has_time then null else t.scheduled_by end,
          remind_minutes = case when t.due_has_time then null else t.remind_minutes end,
          due_has_time = false
    from prior
    where t.id = prior.id
    returning t.id, t.due_at, t.scheduled_by, t.remind_minutes
  )
  select handed || coalesce(jsonb_agg(jsonb_build_object(
    'kind', 'task',
    'id', moved.id,
    'changes', private.handover_changes(
      jsonb_build_object(
        'ownerId', prior.owner_id,
        'dueAt', private.handover_instant(prior.due_at),
        'dueHasTime', coalesce(prior.due_has_time and prior.due_at is not null, false),
        'scheduledBy', prior.scheduled_by,
        'remindMinutes', prior.remind_minutes
      ),
      jsonb_build_object(
        'ownerId', p_actor,
        'dueAt', private.handover_instant(moved.due_at),
        'dueHasTime', false,
        'scheduledBy', moved.scheduled_by,
        'remindMinutes', moved.remind_minutes
      ),
      array['ownerId', 'dueAt', 'dueHasTime', 'scheduledBy', 'remindMinutes']
    )
  )), '[]'::jsonb)
  into handed
  from moved
  join prior on prior.id = moved.id;

  with moved as (
    update crm.documents d set owner_id = p_actor
    where d.workspace_id = p_workspace and d.owner_id = p_user
    returning d.id
  )
  select handed || coalesce(jsonb_agg(jsonb_build_object('kind', 'document', 'id', moved.id, 'changes', private.handover_changes(owner_only, owner_now, array['ownerId']))), '[]'::jsonb)
  into handed from moved;

  update crm.task_occurrence_changes c
  set due_at = date_trunc('day', c.due_at at time zone 'Europe/London') at time zone 'Europe/London',
      due_has_time = false
  from crm.task_series s
  where c.series_id = s.id
    and s.workspace_id = p_workspace
    and s.owner_id = p_user
    and c.due_has_time;
  insert into crm.task_participants (task_id, user_id, added_by)
  select s.current_task_id, p_actor, p_actor
  from crm.task_series s
  join crm.tasks t on t.id = s.current_task_id
  where s.workspace_id = p_workspace and (s.owner_id = p_user or (s.owner_id is null and s.created_by_user_id = p_user))
    and t.owner_id is distinct from p_actor and t.created_by_user_id is distinct from p_actor
  on conflict do nothing;
  with series_events as (
    insert into crm.audit_events (workspace_id, event_type, entity_type, entity_id, actor_type, actor_user_id, source, source_url, operation, changes)
    select p_workspace, 'task_series.updated', 'task', handed_series.anchor, 'user', p_actor, p_source, p_source_url, p_operation,
      jsonb_build_object(
        'series', jsonb_build_object('id', handed_series.id),
        'handedOver', jsonb_build_object('from', p_user, 'to', case when handed_series.owner_id is null or handed_series.owner_id = p_user then p_actor else handed_series.owner_id end, 'owner', handed_series.owner_id = p_user, 'creator', handed_series.created_by_user_id = p_user)
      )
    from (
      select s.id, s.owner_id, s.created_by_user_id, coalesce(s.current_task_id, private.series_anchor_task(s.id)) as anchor
      from crm.task_series s
      where s.workspace_id = p_workspace and (s.owner_id = p_user or s.created_by_user_id = p_user)
        and (s.current_task_id is not null or (s.split_from_id is not null and s.ended_at is null and s.archived_at is null))
    ) handed_series
    where handed_series.anchor is not null
    returning id, event_type, entity_type, entity_id, changes, created_at
  )
  insert into crm.webhook_deliveries (workspace_id, endpoint_id, event_id, event_type, payload)
  select p_workspace, endpoint.id, series_events.id, series_events.event_type, jsonb_build_object(
    'id', series_events.id,
    'type', series_events.event_type,
    'createdAt', private.handover_instant(series_events.created_at),
    'workspaceId', p_workspace,
    'entity', jsonb_build_object('type', series_events.entity_type, 'id', series_events.entity_id),
    'actor', jsonb_build_object('type', 'user', 'userId', p_actor, 'agentId', null),
    'source', p_source,
    'sourceUrl', p_source_url,
    'data', series_events.changes
  )
  from series_events
  join crm.webhook_endpoints endpoint
    on endpoint.workspace_id = p_workspace
   and endpoint.archived_at is null
   and endpoint.enabled
   and (series_events.event_type = any(endpoint.events) or '*' = any(endpoint.events));
  update crm.task_series s
  set owner_id = p_actor,
      at = null,
      remind_minutes = null,
      roll_pending = case when s.ended_at is null and s.archived_at is null then true else s.roll_pending end
  where s.workspace_id = p_workspace and s.owner_id = p_user;
  update crm.task_series s set created_by_user_id = coalesce(s.owner_id, p_actor)
  where s.workspace_id = p_workspace and s.created_by_user_id = p_user;

  with items as (
    select item ->> 'kind' as kind, (item ->> 'id')::uuid as id, item -> 'changes' as changes
    from jsonb_array_elements(handed) as item
  ),
  events as (
    insert into crm.audit_events (workspace_id, event_type, entity_type, entity_id, actor_type, actor_user_id, source, source_url, operation, changes)
    select p_workspace, items.kind || '.updated', items.kind, items.id, 'user', p_actor, p_source, p_source_url, p_operation, items.changes
    from items
    returning id, event_type, entity_type, entity_id, changes, created_at
  )
  insert into crm.webhook_deliveries (workspace_id, endpoint_id, event_id, event_type, payload)
  select p_workspace, endpoint.id, events.id, events.event_type, jsonb_build_object(
    'id', events.id,
    'type', events.event_type,
    'createdAt', private.handover_instant(events.created_at),
    'workspaceId', p_workspace,
    'entity', jsonb_build_object('type', events.entity_type, 'id', events.entity_id),
    'actor', jsonb_build_object('type', 'user', 'userId', p_actor, 'agentId', null),
    'source', p_source,
    'sourceUrl', p_source_url,
    'data', events.changes
  )
  from events
  join crm.webhook_endpoints endpoint
    on endpoint.workspace_id = p_workspace
   and endpoint.archived_at is null
   and endpoint.enabled
   and (events.event_type = any(endpoint.events) or '*' = any(endpoint.events));

  update crm.webhook_endpoints set created_by_user_id = p_actor
  where workspace_id = p_workspace and created_by_user_id = p_user;

  with cleared as (
    update crm.campaign_senders s set user_id = null
    where s.workspace_id = p_workspace and s.user_id = p_user
    returning s.id, s.provider, s.external_id, s.name
  )
  select coalesce(jsonb_agg(jsonb_build_object('id', cleared.id, 'provider', cleared.provider, 'externalId', cleared.external_id, 'name', cleared.name)), '[]'::jsonb)
  into cleared_senders from cleared;

  with sender_events as (
    insert into crm.audit_events (workspace_id, event_type, entity_type, entity_id, actor_type, actor_user_id, source, source_url, operation, changes)
    select p_workspace, 'campaign.sender_linked', 'campaign_sender', (item ->> 'id')::uuid, 'user', p_actor, p_source, p_source_url, p_operation,
      jsonb_build_object(
        'provider', item ->> 'provider',
        'sender', jsonb_build_object('id', item ->> 'id', 'externalId', item ->> 'externalId', 'name', item ->> 'name'),
        'linked', null,
        'unlinked', p_user
      )
    from jsonb_array_elements(cleared_senders) as item
    returning id, event_type, entity_type, entity_id, changes, created_at
  )
  insert into crm.webhook_deliveries (workspace_id, endpoint_id, event_id, event_type, payload)
  select p_workspace, endpoint.id, sender_events.id, sender_events.event_type, jsonb_build_object(
    'id', sender_events.id,
    'type', sender_events.event_type,
    'createdAt', private.handover_instant(sender_events.created_at),
    'workspaceId', p_workspace,
    'entity', jsonb_build_object('type', sender_events.entity_type, 'id', sender_events.entity_id),
    'actor', jsonb_build_object('type', 'user', 'userId', p_actor, 'agentId', null),
    'source', p_source,
    'sourceUrl', p_source_url,
    'data', sender_events.changes
  )
  from sender_events
  join crm.webhook_endpoints endpoint
    on endpoint.workspace_id = p_workspace
   and endpoint.archived_at is null
   and endpoint.enabled
   and (sender_events.event_type = any(endpoint.events) or '*' = any(endpoint.events));

  update crm.workflow_runs r
    set status = 'cancelled', waiting_for = null, resume_at = null, finished_at = now()
  where r.workspace_id = p_workspace and r.owner_id = p_user and r.parent_run_id is null and r.status in ('queued', 'running', 'waiting');
  update crm.workflow_runs r
    set status = 'cancelled', waiting_for = null, resume_at = null, finished_at = now()
  where r.workspace_id = p_workspace and r.owner_id = p_user and r.parent_run_id is not null and r.status in ('queued', 'running', 'waiting');

  if next_home is not null then
    perform private.move_personal_rows(p_user, p_workspace, next_home);
  else
    update crm.mailbox_connections
      set status = 'disconnected', refresh_token = null, access_token = null, access_token_expires_at = null
      where workspace_id = p_workspace and user_id = p_user;
    update crm.calendar_accounts
      set status = 'disconnected', refresh_token = null, access_token = null, access_token_expires_at = null
      where workspace_id = p_workspace and user_id = p_user;
    delete from crm.ai_accounts where workspace_id = p_workspace and user_id = p_user;
    update crm.ai_companions set revoked_at = now()
      where workspace_id = p_workspace and user_id = p_user and revoked_at is null;
  end if;
  delete from crm.granola_keys where workspace_id = p_workspace and user_id = p_user;
  delete from crm.readwise_keys where workspace_id = p_workspace and user_id = p_user;
  delete from crm.recall_keys where workspace_id = p_workspace and user_id = p_user;
  delete from crm.mcp_servers where workspace_id = p_workspace and user_id = p_user;
  update crm.personal_tokens set revoked_at = now()
    where workspace_id = p_workspace and user_id = p_user and revoked_at is null;
  update crm.agent_mail_messages
    set status = 'failed', status_reason = 'They left the workspace.', advancing_until = null
    where workspace_id = p_workspace and user_id = p_user and status in ('received', 'working') and replied_at is null;
  delete from crm.agent_mail_threads where workspace_id = p_workspace and user_id = p_user;
  delete from crm.workspace_members where workspace_id = p_workspace and user_id = p_user;

  return query
    select item ->> 'kind', (item ->> 'id')::uuid
    from jsonb_array_elements(handed) as item
    union all
    select 'campaign_sender', (item ->> 'id')::uuid
    from jsonb_array_elements(cleared_senders) as item;
end;
$$;

revoke all on function private.team_remove_records(uuid, uuid, uuid, text, text, text) from public;
grant execute on function private.team_remove_records(uuid, uuid, uuid, text, text, text) to crm_app;

reset lock_timeout;
