set lock_timeout = '5s';

alter table crm.task_run_settings add column if not exists yolo boolean not null default false;

grant update (yolo) on crm.task_run_settings to authenticated;
