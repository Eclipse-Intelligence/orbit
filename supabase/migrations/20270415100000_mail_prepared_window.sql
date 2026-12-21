set lock_timeout = '3s';

alter table crm.mail_prepared add column if not exists window_from date;
alter table crm.mail_prepared add column if not exists window_to date;
