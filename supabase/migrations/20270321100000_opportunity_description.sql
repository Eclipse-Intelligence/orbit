set lock_timeout = '5s';

alter table crm.opportunities add column if not exists description text;

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'opportunities_description_length' and conrelid = 'crm.opportunities'::regclass
  ) then
    alter table crm.opportunities
      add constraint opportunities_description_length check (description is null or char_length(description) <= 10000);
  end if;
end;
$$;
