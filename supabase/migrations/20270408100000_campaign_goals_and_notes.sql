set lock_timeout = '5s';

alter table crm.campaigns add column if not exists goal text not null default '';
alter table crm.campaigns drop constraint if exists campaigns_goal_length;
alter table crm.campaigns
  add constraint campaigns_goal_length check (char_length(goal) <= 2000) not valid;
alter table crm.campaigns validate constraint campaigns_goal_length;

grant update (goal) on crm.campaigns to authenticated;

create table if not exists crm.campaign_notes (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references crm.workspaces (id) on delete cascade,
  campaign_id uuid not null,
  title text not null default '',
  body text not null,
  workflow_id uuid references crm.workflows (id) on delete set null,
  workflow_name text not null default '',
  steps jsonb not null default '[]'::jsonb,
  results jsonb not null default '{}'::jsonb,
  dedupe_key text not null,
  created_by uuid references crm.profiles (id) on delete set null,
  created_at timestamptz not null default now(),
  constraint campaign_notes_campaign_fk foreign key (campaign_id, workspace_id)
    references crm.campaigns (id, workspace_id) on delete cascade,
  constraint campaign_notes_title_length check (char_length(title) <= 200),
  constraint campaign_notes_body_length check (char_length(body) between 1 and 20000),
  constraint campaign_notes_workflow_name_length check (char_length(workflow_name) <= 120),
  constraint campaign_notes_dedupe_length check (char_length(dedupe_key) between 1 and 500),
  constraint campaign_notes_dedupe unique (campaign_id, dedupe_key)
);

create index if not exists campaign_notes_campaign_idx on crm.campaign_notes (campaign_id, created_at desc);
create index if not exists campaign_notes_workflow_idx on crm.campaign_notes (workflow_id) where workflow_id is not null;

alter table crm.campaign_notes enable row level security;
alter table crm.campaign_notes force row level security;

drop policy if exists campaign_notes_select_member on crm.campaign_notes;
create policy campaign_notes_select_member on crm.campaign_notes
  for select to authenticated using (workspace_id in (select private.user_workspace_ids()));
drop policy if exists campaign_notes_insert_member on crm.campaign_notes;
create policy campaign_notes_insert_member on crm.campaign_notes
  for insert to authenticated
  with check (
    workspace_id in (select private.user_workspace_ids())
    and created_by = (select private.session_user_id())
    and exists (select 1 from crm.campaigns k where k.id = campaign_id and k.workspace_id = campaign_notes.workspace_id)
  );
drop policy if exists campaign_notes_delete_member on crm.campaign_notes;
create policy campaign_notes_delete_member on crm.campaign_notes
  for delete to authenticated using (workspace_id in (select private.user_workspace_ids()));
drop policy if exists campaign_notes_select_agent on crm.campaign_notes;
create policy campaign_notes_select_agent on crm.campaign_notes
  for select to crm_agent using (workspace_id = (select private.request_workspace_id()));

revoke all on crm.campaign_notes from anon, authenticated, crm_agent;
grant select on crm.campaign_notes to authenticated, crm_agent;
grant delete on crm.campaign_notes to authenticated;
grant insert (workspace_id, campaign_id, title, body, workflow_id, workflow_name, steps, results, dedupe_key, created_by) on crm.campaign_notes to authenticated;

reset lock_timeout;
