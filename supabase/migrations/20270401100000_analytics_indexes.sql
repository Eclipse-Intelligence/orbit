reset lock_timeout;

create index concurrently if not exists document_events_workspace_type_occurred_idx
  on crm.document_events (workspace_id, type, occurred_at desc);

create index concurrently if not exists documents_workspace_owner_updated_idx
  on crm.documents (workspace_id, owner_id, updated_at desc)
  where archived_at is null;

create index concurrently if not exists opportunities_workspace_owner_status_idx
  on crm.opportunities (workspace_id, owner_id, status)
  where archived_at is null;

create index concurrently if not exists opportunity_stage_entries_workspace_entered_idx
  on crm.opportunity_stage_entries (workspace_id, entered_at desc);
