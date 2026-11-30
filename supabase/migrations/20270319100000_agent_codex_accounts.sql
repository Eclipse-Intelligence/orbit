set lock_timeout = '3s';

alter table crm.ai_companions add column if not exists accounts jsonb not null default '{}'::jsonb;

alter table crm.ai_companions drop constraint if exists ai_companions_accounts_object;
alter table crm.ai_companions add constraint ai_companions_accounts_object check (jsonb_typeof(accounts) = 'object' and pg_column_size(accounts) <= 2000);

grant select (accounts), update (accounts) on crm.ai_companions to authenticated;

reset lock_timeout;
