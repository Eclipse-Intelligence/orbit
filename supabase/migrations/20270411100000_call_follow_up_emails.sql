set lock_timeout = '5s';

alter table crm.follow_up_suggestions add column if not exists recipients jsonb;
alter table crm.follow_up_suggestions add column if not exists external_id text;

alter table crm.follow_up_suggestions drop constraint if exists follow_up_suggestions_recipients;
alter table crm.follow_up_suggestions
  add constraint follow_up_suggestions_recipients check (recipients is null or jsonb_typeof(recipients) = 'array');

alter table crm.follow_up_suggestions drop constraint if exists follow_up_suggestions_body;
alter table crm.follow_up_suggestions
  add constraint follow_up_suggestions_body check (body is null or char_length(body) <= 20000);

create unique index if not exists follow_up_suggestions_call_idx
  on crm.follow_up_suggestions (user_id, source, external_id) where external_id is not null;

reset lock_timeout;
