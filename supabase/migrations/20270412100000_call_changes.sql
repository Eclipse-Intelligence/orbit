set lock_timeout = '5s';

create table if not exists crm.call_change_checks (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references crm.profiles (id) on delete cascade,
  activity_id uuid not null references crm.activities (id) on delete cascade,
  source text not null,
  external_id text not null,
  call_at timestamptz not null,
  state text not null default 'failed',
  attempts smallint not null default 1,
  error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint call_change_checks_source check (source in ('teams', 'granola')),
  constraint call_change_checks_state check (state in ('failed', 'done')),
  constraint call_change_checks_error check (error is null or char_length(error) <= 500),
  constraint call_change_checks_activity unique (user_id, activity_id),
  constraint call_change_checks_call unique (user_id, source, external_id),
  constraint call_change_checks_owner unique (id, user_id)
);

create index if not exists call_change_checks_activity_idx on crm.call_change_checks (activity_id);

create table if not exists crm.call_changes (
  id uuid primary key default gen_random_uuid(),
  check_id uuid not null,
  user_id uuid not null,
  opportunity_id uuid not null references crm.opportunities (id) on delete cascade,
  field text not null,
  from_value text,
  to_value text not null,
  currency text,
  quote text not null,
  quote_at integer not null,
  speaker text,
  state text not null default 'waiting',
  audit_event_id uuid,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint call_changes_check foreign key (check_id, user_id) references crm.call_change_checks (id, user_id) on delete cascade,
  constraint call_changes_field check (field in ('value', 'close_date', 'stage')),
  constraint call_changes_currency check ((field = 'value') = (currency is not null)),
  constraint call_changes_quote check (char_length(quote) between 1 and 2000),
  constraint call_changes_state check (state in ('waiting', 'accepted', 'dismissed', 'closed')),
  constraint call_changes_once unique (check_id, opportunity_id, field)
);

create unique index if not exists call_changes_waiting_idx on crm.call_changes (user_id, opportunity_id, field) where state = 'waiting';
create index if not exists call_changes_opportunity_idx on crm.call_changes (opportunity_id);

alter table crm.call_change_checks enable row level security;
alter table crm.call_change_checks force row level security;
alter table crm.call_changes enable row level security;
alter table crm.call_changes force row level security;

drop policy if exists call_change_checks_owner on crm.call_change_checks;
create policy call_change_checks_owner on crm.call_change_checks
  for all to authenticated
  using (user_id = (select private.session_user_id()))
  with check (user_id = (select private.session_user_id()));

drop policy if exists call_changes_owner on crm.call_changes;
create policy call_changes_owner on crm.call_changes
  for all to authenticated
  using (
    user_id = (select private.session_user_id())
    and exists (select 1 from crm.opportunities o where o.id = opportunity_id and o.workspace_id in (select private.user_workspace_ids()))
  )
  with check (
    user_id = (select private.session_user_id())
    and exists (select 1 from crm.opportunities o where o.id = opportunity_id and o.workspace_id in (select private.user_workspace_ids()))
  );

revoke all on crm.call_change_checks from anon, authenticated, crm_agent;
revoke all on crm.call_changes from anon, authenticated, crm_agent;
grant select, insert, update on crm.call_change_checks to authenticated;
grant select, insert, update on crm.call_changes to authenticated;

reset lock_timeout;
