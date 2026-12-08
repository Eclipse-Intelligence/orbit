set lock_timeout = '5s';

alter table crm.companies add column if not exists clickup_folder_id text;
alter table crm.companies add column if not exists clickup_folder_name text;

alter table crm.companies drop constraint if exists companies_clickup_folder;
alter table crm.companies add constraint companies_clickup_folder check (
  (clickup_folder_id is null) = (clickup_folder_name is null)
  and (clickup_folder_id is null or clickup_folder_id ~ '^[A-Za-z0-9_-]{1,100}$')
  and (clickup_folder_name is null or char_length(clickup_folder_name) between 1 and 200)
);

reset lock_timeout;
