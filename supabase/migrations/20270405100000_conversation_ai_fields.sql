set lock_timeout = '5s';

alter table crm.ai_fields add column if not exists source text not null default 'web';
alter table crm.ai_fields add column if not exists object text not null default 'company';
alter table crm.ai_fields add column if not exists reads text[] not null default '{}';

alter table crm.ai_fields drop constraint if exists ai_fields_kind;
alter table crm.ai_fields add constraint ai_fields_kind check (kind in ('yes_no', 'number', 'text', 'pick', 'date'));
alter table crm.ai_fields drop constraint if exists ai_fields_source;
alter table crm.ai_fields add constraint ai_fields_source check (
  (source = 'web' and object = 'company' and kind <> 'date' and reads = '{}')
  or (
    source = 'conversations' and object in ('company', 'opportunity')
    and cardinality(reads) > 0 and reads <@ array['calls', 'notes', 'campaigns']
  )
);

alter table crm.ai_field_answers add column if not exists value_date date;
alter table crm.ai_field_answers add column if not exists source_activity_id uuid references crm.activities (id) on delete set null;
alter table crm.ai_field_answers add column if not exists source_message_id uuid references crm.campaign_messages (id) on delete set null;
alter table crm.ai_field_answers add column if not exists source_at timestamptz;
alter table crm.ai_field_answers add column if not exists basis text;

create index if not exists ai_field_answers_source_activity_idx on crm.ai_field_answers (source_activity_id) where source_activity_id is not null;
create index if not exists ai_field_answers_source_message_idx on crm.ai_field_answers (source_message_id) where source_message_id is not null;

create table if not exists crm.ai_field_opportunity_answers (
  field_id uuid not null references crm.ai_fields (id) on delete cascade,
  opportunity_id uuid not null references crm.opportunities (id) on delete cascade,
  workspace_id uuid not null references crm.workspaces (id) on delete cascade,
  state text not null default 'pending',
  value_bool boolean,
  value_number numeric,
  value_text text,
  value_options text[],
  value_date date,
  reason text,
  source_activity_id uuid references crm.activities (id) on delete set null,
  source_message_id uuid references crm.campaign_messages (id) on delete set null,
  source_at timestamptz,
  basis text,
  checked_at timestamptz,
  manual boolean not null default false,
  manual_at timestamptz,
  manual_by uuid references crm.profiles (id) on delete set null,
  primary key (field_id, opportunity_id),
  constraint ai_field_opportunity_answers_state check (state in ('pending', 'answered', 'unknown')),
  constraint ai_field_opportunity_answers_text_length check (value_text is null or char_length(value_text) <= 300),
  constraint ai_field_opportunity_answers_reason_length check (reason is null or char_length(reason) <= 600)
);

create index if not exists ai_field_opportunity_answers_opportunity_idx on crm.ai_field_opportunity_answers (opportunity_id);
create index if not exists ai_field_opportunity_answers_workspace_idx on crm.ai_field_opportunity_answers (workspace_id, field_id);
create index if not exists ai_field_opportunity_answers_manual_by_idx on crm.ai_field_opportunity_answers (manual_by) where manual_by is not null;
create index if not exists ai_field_opportunity_answers_activity_idx on crm.ai_field_opportunity_answers (source_activity_id) where source_activity_id is not null;
create index if not exists ai_field_opportunity_answers_message_idx on crm.ai_field_opportunity_answers (source_message_id) where source_message_id is not null;

alter table crm.ai_field_opportunity_answers enable row level security;
alter table crm.ai_field_opportunity_answers force row level security;

drop policy if exists ai_field_opportunity_answers_read on crm.ai_field_opportunity_answers;
create policy ai_field_opportunity_answers_read on crm.ai_field_opportunity_answers for select to authenticated
  using (workspace_id in (select private.user_workspace_ids()));
drop policy if exists ai_field_opportunity_answers_admin_insert on crm.ai_field_opportunity_answers;
create policy ai_field_opportunity_answers_admin_insert on crm.ai_field_opportunity_answers for insert to authenticated
  with check (workspace_id in (select private.user_workspace_ids()) and private.is_workspace_admin(workspace_id));
drop policy if exists ai_field_opportunity_answers_admin_update on crm.ai_field_opportunity_answers;
create policy ai_field_opportunity_answers_admin_update on crm.ai_field_opportunity_answers for update to authenticated
  using (workspace_id in (select private.user_workspace_ids()) and private.is_workspace_admin(workspace_id))
  with check (workspace_id in (select private.user_workspace_ids()) and private.is_workspace_admin(workspace_id));
drop policy if exists ai_field_opportunity_answers_admin_delete on crm.ai_field_opportunity_answers;
create policy ai_field_opportunity_answers_admin_delete on crm.ai_field_opportunity_answers for delete to authenticated
  using (workspace_id in (select private.user_workspace_ids()) and private.is_workspace_admin(workspace_id));
drop policy if exists ai_field_opportunity_answers_agent on crm.ai_field_opportunity_answers;
create policy ai_field_opportunity_answers_agent on crm.ai_field_opportunity_answers for select to crm_agent
  using (workspace_id = (select private.request_workspace_id()));

revoke all on crm.ai_field_opportunity_answers from anon, authenticated, crm_agent;
grant select, insert, update, delete on crm.ai_field_opportunity_answers to authenticated;
grant select on crm.ai_field_opportunity_answers to crm_agent;

create table if not exists crm.conversation_field_queue (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references crm.companies (id) on delete cascade,
  backlog boolean not null default false,
  queued_at timestamptz not null default now(),
  next_attempt_at timestamptz not null default now(),
  attempts integer not null default 0,
  claimed_at timestamptz,
  claim_token uuid
);

create index if not exists conversation_field_queue_due_idx on crm.conversation_field_queue (backlog, next_attempt_at, id);
create index if not exists conversation_field_queue_company_idx on crm.conversation_field_queue (company_id);
create index if not exists conversation_field_queue_token_idx on crm.conversation_field_queue (claim_token) where claim_token is not null;

alter table crm.conversation_field_queue enable row level security;
alter table crm.conversation_field_queue force row level security;

drop policy if exists conversation_field_queue_insert on crm.conversation_field_queue;
create policy conversation_field_queue_insert on crm.conversation_field_queue for insert to authenticated
  with check (company_id in (select c.id from crm.companies c where private.is_workspace_admin(c.workspace_id)));

revoke all on crm.conversation_field_queue from anon, authenticated, crm_agent;
grant insert (company_id, backlog) on crm.conversation_field_queue to authenticated;

create or replace function private.queue_conversation_fields(p_workspace uuid, p_company uuid, p_contact uuid, p_opportunity uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if not exists (select 1 from crm.ai_fields f where f.workspace_id = p_workspace and f.source = 'conversations' and not f.paused) then
    return;
  end if;
  insert into crm.conversation_field_queue (company_id)
  select c.id from crm.companies c
  where c.workspace_id = p_workspace
    and c.id = coalesce(
      p_company,
      (select o.company_id from crm.opportunities o where o.id = p_opportunity),
      (select t.company_id from crm.contacts t where t.id = p_contact)
    );
end;
$$;

create or replace function private.conversation_fields_on_activity()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform private.queue_conversation_fields(new.workspace_id, new.company_id, new.contact_id, new.opportunity_id);
  if tg_op = 'UPDATE' and (old.company_id, old.contact_id, old.opportunity_id) is distinct from (new.company_id, new.contact_id, new.opportunity_id) then
    perform private.queue_conversation_fields(old.workspace_id, old.company_id, old.contact_id, old.opportunity_id);
  end if;
  return null;
end;
$$;

drop trigger if exists conversation_fields_activity_insert on crm.activities;
create trigger conversation_fields_activity_insert
  after insert on crm.activities
  for each row when (new.type in ('call', 'meeting', 'note'))
  execute function private.conversation_fields_on_activity();

drop trigger if exists conversation_fields_activity_update on crm.activities;
create trigger conversation_fields_activity_update
  after update on crm.activities
  for each row when (
    (old.type in ('call', 'meeting', 'note') or new.type in ('call', 'meeting', 'note'))
    and (old.type, old.title, old.body, old.occurred_at, old.archived_at, old.workspace_id, old.company_id, old.contact_id, old.opportunity_id)
      is distinct from (new.type, new.title, new.body, new.occurred_at, new.archived_at, new.workspace_id, new.company_id, new.contact_id, new.opportunity_id)
  )
  execute function private.conversation_fields_on_activity();

create or replace function private.conversation_fields_on_transcript()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform private.queue_conversation_fields(a.workspace_id, a.company_id, a.contact_id, a.opportunity_id)
  from crm.activities a where a.id = new.activity_id;
  return null;
end;
$$;

drop trigger if exists conversation_fields_transcript_insert on crm.call_insights;
create trigger conversation_fields_transcript_insert
  after insert on crm.call_insights
  for each row execute function private.conversation_fields_on_transcript();

drop trigger if exists conversation_fields_transcript_update on crm.call_insights;
create trigger conversation_fields_transcript_update
  after update on crm.call_insights
  for each row when (old.transcript is distinct from new.transcript)
  execute function private.conversation_fields_on_transcript();

create or replace function private.conversation_fields_on_message()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform private.queue_conversation_fields(new.workspace_id, p.company_id, p.contact_id, null)
  from crm.campaign_prospects p where p.id = new.prospect_id;
  return null;
end;
$$;

drop trigger if exists conversation_fields_message_insert on crm.campaign_messages;
create trigger conversation_fields_message_insert
  after insert on crm.campaign_messages
  for each row when ((new.direction = 'inbound' and not new.automatic) or new.sent_by_user_id is not null)
  execute function private.conversation_fields_on_message();

drop trigger if exists conversation_fields_message_update on crm.campaign_messages;
create trigger conversation_fields_message_update
  after update on crm.campaign_messages
  for each row when (
    (new.direction = 'inbound' or new.sent_by_user_id is not null)
    and (old.body, old.automatic, old.send_state) is distinct from (new.body, new.automatic, new.send_state)
  )
  execute function private.conversation_fields_on_message();

create or replace function private.conversation_fields_on_opportunity()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if tg_op = 'UPDATE' and old.workspace_id <> new.workspace_id then
    delete from crm.ai_field_opportunity_answers a where a.opportunity_id = new.id;
  end if;
  perform private.queue_conversation_fields(new.workspace_id, new.company_id, null, null);
  return null;
end;
$$;

drop trigger if exists conversation_fields_opportunity_insert on crm.opportunities;
create trigger conversation_fields_opportunity_insert
  after insert on crm.opportunities
  for each row execute function private.conversation_fields_on_opportunity();

drop trigger if exists conversation_fields_opportunity_update on crm.opportunities;
create trigger conversation_fields_opportunity_update
  after update on crm.opportunities
  for each row when (
    (old.workspace_id, old.company_id, old.status, old.archived_at) is distinct from (new.workspace_id, new.company_id, new.status, new.archived_at)
  )
  execute function private.conversation_fields_on_opportunity();

create or replace function private.claim_conversation_fields()
returns table (company_id uuid, workspace_id uuid, claim_token uuid, attempts integer)
language plpgsql
security definer
set search_path = ''
as $$
#variable_conflict use_column
declare
  v_company uuid;
  v_token uuid := gen_random_uuid();
begin
  perform pg_advisory_xact_lock(hashtextextended('conversation-fields-claim', 0));
  delete from crm.conversation_field_queue q
  where q.attempts >= 20 and (q.claimed_at is null or q.claimed_at <= now() - interval '5 minutes');
  select q.company_id into v_company
  from crm.conversation_field_queue q
  where q.next_attempt_at <= now()
    and not exists (
      select 1 from crm.conversation_field_queue b
      where b.company_id = q.company_id and b.claimed_at > now() - interval '5 minutes'
    )
  order by q.backlog, q.next_attempt_at, q.id
  limit 1;
  if v_company is null then
    return;
  end if;
  update crm.conversation_field_queue q
    set claimed_at = now(), claim_token = v_token, attempts = q.attempts + 1
  where q.company_id = v_company;
  return query
    select v_company, c.workspace_id, v_token, (select max(q.attempts) from crm.conversation_field_queue q where q.claim_token = v_token)
    from crm.companies c where c.id = v_company;
end;
$$;

create or replace function private.finish_conversation_fields(p_token uuid)
returns void
language sql
security definer
set search_path = ''
as $$
  delete from crm.conversation_field_queue where claim_token = p_token;
$$;

create or replace function private.retry_conversation_fields(p_token uuid, p_delay_seconds integer, p_counts boolean)
returns void
language sql
security definer
set search_path = ''
as $$
  update crm.conversation_field_queue
    set claimed_at = null, claim_token = null,
        attempts = case when p_counts then attempts else greatest(0, attempts - 1) end,
        next_attempt_at = now() + make_interval(secs => greatest(0, p_delay_seconds))
  where claim_token = p_token;
$$;

revoke all on function private.queue_conversation_fields(uuid, uuid, uuid, uuid) from public;
revoke all on function private.conversation_fields_on_activity() from public;
revoke all on function private.conversation_fields_on_transcript() from public;
revoke all on function private.conversation_fields_on_message() from public;
revoke all on function private.conversation_fields_on_opportunity() from public;
revoke all on function private.claim_conversation_fields() from public;
revoke all on function private.finish_conversation_fields(uuid) from public;
revoke all on function private.retry_conversation_fields(uuid, integer, boolean) from public;
grant execute on function private.claim_conversation_fields() to crm_app;
grant execute on function private.finish_conversation_fields(uuid) to crm_app;
grant execute on function private.retry_conversation_fields(uuid, integer, boolean) to crm_app;

reset lock_timeout;
