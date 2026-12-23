set lock_timeout = '5s';

alter table crm.tasks add column if not exists deadline date;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'tasks_deadline_needs_due' and conrelid = 'crm.tasks'::regclass) then
    alter table crm.tasks add constraint tasks_deadline_needs_due check (deadline is null or due_at is not null);
  end if;
end $$;

reset lock_timeout;
