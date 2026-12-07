set lock_timeout = '5s';

create or replace function private.conversation_fields_on_prospect()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if not exists (select 1 from crm.campaign_messages m where m.prospect_id = new.id and (m.direction = 'inbound' or m.sent_by_user_id is not null)) then
    return null;
  end if;
  perform private.queue_conversation_fields(new.workspace_id, new.company_id, new.contact_id, null);
  perform private.queue_conversation_fields(old.workspace_id, old.company_id, old.contact_id, null);
  return null;
end;
$$;

drop trigger if exists conversation_fields_prospect_update on crm.campaign_prospects;
create trigger conversation_fields_prospect_update
  after update on crm.campaign_prospects
  for each row when ((old.company_id, old.contact_id) is distinct from (new.company_id, new.contact_id))
  execute function private.conversation_fields_on_prospect();

create or replace function private.conversation_fields_on_contact()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if new.company_id is not null then
    perform private.queue_conversation_fields(new.workspace_id, new.company_id, null, null);
  end if;
  if old.company_id is not null then
    perform private.queue_conversation_fields(old.workspace_id, old.company_id, null, null);
  end if;
  return null;
end;
$$;

drop trigger if exists conversation_fields_contact_update on crm.contacts;
create trigger conversation_fields_contact_update
  after update on crm.contacts
  for each row when (old.company_id is distinct from new.company_id)
  execute function private.conversation_fields_on_contact();

create or replace function private.conversation_fields_on_company()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform private.queue_conversation_fields(new.workspace_id, new.id, null, null);
  return null;
end;
$$;

drop trigger if exists conversation_fields_company_restore on crm.companies;
create trigger conversation_fields_company_restore
  after update on crm.companies
  for each row when (old.archived_at is not null and new.archived_at is null)
  execute function private.conversation_fields_on_company();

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
      where b.company_id = q.company_id
        and (b.claimed_at > now() - interval '5 minutes' or (q.backlog and b.backlog and b.queued_at > now() - interval '2 minutes'))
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

revoke all on function private.conversation_fields_on_prospect() from public;
revoke all on function private.conversation_fields_on_contact() from public;
revoke all on function private.conversation_fields_on_company() from public;
revoke all on function private.claim_conversation_fields() from public;
grant execute on function private.claim_conversation_fields() to crm_app;

reset lock_timeout;
