set lock_timeout = '3s';

alter table crm.ai_companions add column if not exists accounts jsonb not null default '{}'::jsonb;
alter table crm.ai_companions add column if not exists codex_rules jsonb not null default '[]'::jsonb;
alter table crm.ai_companions add column if not exists rule_removals jsonb not null default '[]'::jsonb;

alter table crm.ai_companions drop constraint if exists ai_companions_accounts_object;
alter table crm.ai_companions add constraint ai_companions_accounts_object check (jsonb_typeof(accounts) = 'object' and pg_column_size(accounts) <= 2000);
alter table crm.ai_companions drop constraint if exists ai_companions_codex_rules_array;
alter table crm.ai_companions add constraint ai_companions_codex_rules_array check (jsonb_typeof(codex_rules) = 'array' and pg_column_size(codex_rules) <= 500000);
alter table crm.ai_companions drop constraint if exists ai_companions_rule_removals_array;
alter table crm.ai_companions add constraint ai_companions_rule_removals_array check (jsonb_typeof(rule_removals) = 'array' and pg_column_size(rule_removals) <= 500000);

grant select (accounts, codex_rules, rule_removals), update (accounts, codex_rules, rule_removals) on crm.ai_companions to authenticated;

alter table crm.assistant_conversations add column if not exists agent_provider text;
alter table crm.assistant_conversations add column if not exists agent_session_pending boolean not null default false;
alter table crm.assistant_conversations add column if not exists agent_prompt_hash text;

alter table crm.assistant_conversations drop constraint if exists assistant_conversations_agent_provider_known;
alter table crm.assistant_conversations add constraint assistant_conversations_agent_provider_known check (agent_provider is null or agent_provider in ('claude', 'codex'));
alter table crm.assistant_conversations drop constraint if exists assistant_conversations_agent_prompt_hash_length;
alter table crm.assistant_conversations add constraint assistant_conversations_agent_prompt_hash_length check (agent_prompt_hash is null or char_length(agent_prompt_hash) <= 100);

grant update (agent_provider, agent_session_pending, agent_prompt_hash) on crm.assistant_conversations to authenticated;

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
    and new.agent_provider is not distinct from old.agent_provider
    and new.agent_session_pending is not distinct from old.agent_session_pending
    and new.agent_prompt_hash is not distinct from old.agent_prompt_hash
  )
  execute function private.set_updated_at();

update crm.assistant_conversations set agent_provider = 'claude' where agent_session_id is not null and agent_provider is null;

create or replace function private.redeem_companion_pairing(p_code_hash text, p_token_hash text, p_name text)
returns table (companion_id uuid, user_id uuid, workspace_id uuid)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_pairing crm.ai_companion_pairings;
  v_id uuid;
  v_removals jsonb;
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

  select coalesce(jsonb_agg(distinct removal), '[]'::jsonb) into v_removals
  from crm.ai_companions c, jsonb_array_elements(c.rule_removals) removal
  where c.user_id = v_pairing.user_id
    and c.revoked_at is null;

  update crm.ai_companions c
  set revoked_at = now()
  where c.user_id = v_pairing.user_id
    and c.revoked_at is null;

  update crm.assistant_conversations c
  set agent_session_id = null, agent_watermark = 0, agent_notes = null, agent_session_pending = false, agent_prompt_hash = null
  where c.user_id = v_pairing.user_id
    and (c.agent_session_id is not null or c.agent_watermark <> 0 or c.agent_notes is not null or c.agent_session_pending or c.agent_prompt_hash is not null);

  insert into crm.ai_companions (workspace_id, user_id, name, token_hash, last_seen_at, rule_removals)
  values (v_pairing.workspace_id, v_pairing.user_id, left(coalesce(nullif(trim(p_name), ''), 'Mac'), 120), p_token_hash, now(), v_removals)
  returning id into v_id;

  return query select v_id, v_pairing.user_id, v_pairing.workspace_id;
end;
$$;

revoke all on function private.redeem_companion_pairing(text, text, text) from public;
grant execute on function private.redeem_companion_pairing(text, text, text) to crm_app;

delete from crm.ai_accounts where provider = 'chatgpt';

reset lock_timeout;
