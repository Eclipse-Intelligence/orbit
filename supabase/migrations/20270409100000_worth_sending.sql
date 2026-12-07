set lock_timeout = '5s';

create table if not exists crm.worth_sending_reads (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references crm.workspaces (id) on delete cascade,
  user_id uuid not null references crm.profiles (id) on delete cascade,
  activity_id uuid references crm.activities (id) on delete cascade,
  message_id uuid references crm.mail_messages (id) on delete cascade,
  text_hash text not null,
  points jsonb not null default '[]'::jsonb,
  said_at timestamptz not null,
  checked_at timestamptz,
  created_at timestamptz not null default now(),
  constraint worth_sending_reads_source check ((activity_id is null) <> (message_id is null)),
  constraint worth_sending_reads_hash check (char_length(text_hash) between 1 and 64),
  constraint worth_sending_reads_points check (jsonb_typeof(points) = 'array')
);

create unique index if not exists worth_sending_reads_activity on crm.worth_sending_reads (user_id, workspace_id, activity_id) where activity_id is not null;
create unique index if not exists worth_sending_reads_message on crm.worth_sending_reads (user_id, workspace_id, message_id) where message_id is not null;
create index if not exists worth_sending_reads_activity_idx on crm.worth_sending_reads (activity_id);
create index if not exists worth_sending_reads_message_idx on crm.worth_sending_reads (message_id);
create index if not exists worth_sending_reads_workspace_idx on crm.worth_sending_reads (workspace_id);

create table if not exists crm.worth_sending (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references crm.workspaces (id) on delete cascade,
  user_id uuid not null references crm.profiles (id) on delete cascade,
  contact_id uuid not null references crm.contacts (id) on delete cascade,
  opportunity_id uuid not null references crm.opportunities (id) on delete cascade,
  day date not null,
  said_in text not null,
  said_at timestamptz not null,
  quote text not null,
  source_kind text not null,
  source_key text not null,
  source_title text not null,
  source_url text,
  source_at timestamptz,
  why text not null,
  created_at timestamptz not null default now(),
  constraint worth_sending_said_in check (said_in in ('call', 'email')),
  constraint worth_sending_source_kind check (source_kind in ('readwise', 'recall', 'knowledge', 'newsletter', 'website')),
  constraint worth_sending_lengths check (
    char_length(quote) between 1 and 600 and char_length(source_key) between 1 and 64 and char_length(source_title) between 1 and 300
    and (source_url is null or char_length(source_url) <= 2000) and char_length(why) between 1 and 400
  )
);

create unique index if not exists worth_sending_once on crm.worth_sending (user_id, contact_id, source_key);
create index if not exists worth_sending_day_idx on crm.worth_sending (user_id, workspace_id, day);
create index if not exists worth_sending_contact_idx on crm.worth_sending (contact_id);
create index if not exists worth_sending_opportunity_idx on crm.worth_sending (opportunity_id);
create index if not exists worth_sending_workspace_idx on crm.worth_sending (workspace_id);

alter table crm.worth_sending_reads enable row level security;
alter table crm.worth_sending_reads force row level security;
alter table crm.worth_sending enable row level security;
alter table crm.worth_sending force row level security;

drop policy if exists worth_sending_reads_owner on crm.worth_sending_reads;
create policy worth_sending_reads_owner on crm.worth_sending_reads for all to authenticated
  using (user_id = (select private.session_user_id()) and workspace_id in (select private.user_workspace_ids()))
  with check (user_id = (select private.session_user_id()) and workspace_id in (select private.user_workspace_ids()));

drop policy if exists worth_sending_owner on crm.worth_sending;
create policy worth_sending_owner on crm.worth_sending for all to authenticated
  using (user_id = (select private.session_user_id()) and workspace_id in (select private.user_workspace_ids()))
  with check (user_id = (select private.session_user_id()) and workspace_id in (select private.user_workspace_ids()));

revoke all on crm.worth_sending_reads, crm.worth_sending from anon, authenticated, crm_agent;
grant select, insert, update, delete on crm.worth_sending_reads to authenticated;
grant select, insert on crm.worth_sending to authenticated;

alter table crm.learning_runs drop constraint if exists learning_runs_kind;
alter table crm.learning_runs add constraint learning_runs_kind check (kind in ('personal', 'business', 'market', 'brief', 'reading'));
alter table crm.learning_runs drop constraint if exists learning_runs_owner;
alter table crm.learning_runs add constraint learning_runs_owner check ((kind in ('personal', 'brief', 'reading')) = (user_id is not null));

reset lock_timeout;
