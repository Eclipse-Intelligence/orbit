set lock_timeout = '5s';

alter table crm.assistant_messages add column if not exists attached jsonb;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'assistant_messages_attached_shape') then
    alter table crm.assistant_messages
      add constraint assistant_messages_attached_shape
      check (attached is null or (role = 'user' and jsonb_typeof(attached) = 'array' and char_length(attached::text) <= 300000));
  end if;
end;
$$;

reset lock_timeout;
