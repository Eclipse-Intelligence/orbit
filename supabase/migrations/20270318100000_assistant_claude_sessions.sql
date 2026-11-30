set lock_timeout = '3s';

alter table crm.assistant_conversations add column if not exists agent_session_id text;
alter table crm.assistant_conversations add column if not exists agent_watermark bigint not null default 0;
alter table crm.assistant_conversations add column if not exists agent_rules jsonb not null default '[]'::jsonb;
alter table crm.assistant_conversations add column if not exists agent_notes text;

alter table crm.assistant_conversations drop constraint if exists assistant_conversations_agent_session_length;
alter table crm.assistant_conversations add constraint assistant_conversations_agent_session_length check (agent_session_id is null or char_length(agent_session_id) <= 200);
alter table crm.assistant_conversations drop constraint if exists assistant_conversations_agent_rules_array;
alter table crm.assistant_conversations add constraint assistant_conversations_agent_rules_array check (jsonb_typeof(agent_rules) = 'array');

alter table crm.assistant_messages add column if not exists agent_key text;
alter table crm.assistant_messages add column if not exists companion_job_id uuid;

alter table crm.assistant_messages drop constraint if exists assistant_messages_agent_key_length;
alter table crm.assistant_messages add constraint assistant_messages_agent_key_length check (agent_key is null or char_length(agent_key) <= 300);

alter table crm.ai_companion_jobs add column if not exists post_seq integer not null default 0;

alter table crm.ai_companions add column if not exists version text;
alter table crm.ai_companions drop constraint if exists ai_companions_version_length;
alter table crm.ai_companions add constraint ai_companions_version_length check (version is null or char_length(version) <= 40);

grant update (agent_session_id, agent_watermark, agent_rules, agent_notes) on crm.assistant_conversations to authenticated;
grant update (tool_calls, tool_name, agent_key, companion_job_id, sources, model, usage) on crm.assistant_messages to authenticated;
grant update (post_seq, agent_mail_id) on crm.ai_companion_jobs to authenticated;
grant select (version) on crm.ai_companions to authenticated;

drop trigger if exists assistant_conversations_set_updated_at on crm.assistant_conversations;
create trigger assistant_conversations_set_updated_at
  before update on crm.assistant_conversations
  for each row
  when (
    new.turn_runner is not distinct from old.turn_runner
    and new.turn_until is not distinct from old.turn_until
    and new.agent_watermark is not distinct from old.agent_watermark
    and new.agent_session_id is not distinct from old.agent_session_id
    and new.agent_notes is not distinct from old.agent_notes
  )
  execute function private.set_updated_at();

create or replace function private.authenticate_companion(p_token_hash text, p_version text)
returns table (companion_id uuid, user_id uuid, workspace_id uuid, name text, version text)
language plpgsql
security definer
set search_path = ''
as $$
begin
  if current_user not in ('crm_app', 'postgres') then
    raise exception 'forbidden' using errcode = '42501';
  end if;

  update crm.ai_companions c
  set last_seen_at = now(), version = coalesce(left(p_version, 40), c.version)
  where c.token_hash = p_token_hash
    and c.revoked_at is null
    and (
      c.last_seen_at is null
      or c.last_seen_at < now() - interval '5 seconds'
      or c.version is distinct from coalesce(left(p_version, 40), c.version)
    );

  return query
  select c.id, c.user_id, c.workspace_id, c.name, c.version
  from crm.ai_companions c
  join crm.workspace_members m on m.user_id = c.user_id and m.workspace_id = c.workspace_id
  where c.token_hash = p_token_hash
    and c.revoked_at is null;
end;
$$;

create or replace function private.redeem_companion_pairing(p_code_hash text, p_token_hash text, p_name text)
returns table (companion_id uuid, user_id uuid, workspace_id uuid)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_pairing crm.ai_companion_pairings;
  v_id uuid;
begin
  if current_user not in ('crm_app', 'postgres') then
    raise exception 'forbidden' using errcode = '42501';
  end if;

  update crm.ai_companion_pairings p
  set used_at = now()
  where p.code_hash = p_code_hash
    and p.used_at is null
    and p.expires_at > now()
  returning * into v_pairing;

  if v_pairing.id is null then
    return;
  end if;

  update crm.ai_companions c
  set revoked_at = now()
  where c.user_id = v_pairing.user_id
    and c.revoked_at is null;

  update crm.assistant_conversations c
  set agent_session_id = null, agent_watermark = 0, agent_notes = null
  where c.user_id = v_pairing.user_id
    and (c.agent_session_id is not null or c.agent_watermark <> 0 or c.agent_notes is not null);

  insert into crm.ai_companions (workspace_id, user_id, name, token_hash, last_seen_at)
  values (v_pairing.workspace_id, v_pairing.user_id, left(coalesce(nullif(trim(p_name), ''), 'Mac'), 120), p_token_hash, now())
  returning id into v_id;

  return query select v_id, v_pairing.user_id, v_pairing.workspace_id;
end;
$$;

revoke all on function private.authenticate_companion(text, text) from public;
grant execute on function private.authenticate_companion(text, text) to crm_app;
revoke all on function private.redeem_companion_pairing(text, text, text) from public;
grant execute on function private.redeem_companion_pairing(text, text, text) to crm_app;

reset lock_timeout;

create unique index concurrently if not exists assistant_messages_agent_key_idx on crm.assistant_messages (conversation_id, agent_key) where agent_key is not null;

create index concurrently if not exists assistant_messages_companion_job_idx on crm.assistant_messages (companion_job_id) where companion_job_id is not null;
