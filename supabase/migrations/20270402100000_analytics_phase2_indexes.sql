reset lock_timeout;

create index concurrently if not exists campaign_events_workspace_occurred_idx
  on crm.campaign_events (workspace_id, occurred_at desc);

create index concurrently if not exists companies_workspace_created_idx
  on crm.companies (workspace_id, created_at desc)
  where archived_at is null;

create index concurrently if not exists contacts_workspace_created_idx
  on crm.contacts (workspace_id, created_at desc)
  where archived_at is null;
