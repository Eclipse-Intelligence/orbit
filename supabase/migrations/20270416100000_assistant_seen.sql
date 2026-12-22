set lock_timeout = '3s';

alter table crm.assistant_conversations add column if not exists seen_at timestamptz not null default now();

grant update (seen_at) on crm.assistant_conversations to authenticated;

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
    and new.seen_at is not distinct from old.seen_at
  )
  execute function private.set_updated_at();
