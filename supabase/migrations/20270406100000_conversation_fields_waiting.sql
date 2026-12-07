create or replace function private.conversation_fields_waiting(p_workspace uuid)
returns integer
language sql
stable
security definer
set search_path = ''
as $$
  select count(distinct q.company_id)::integer
  from crm.conversation_field_queue q
  join crm.companies c on c.id = q.company_id
  where c.workspace_id = p_workspace;
$$;

revoke all on function private.conversation_fields_waiting(uuid) from public;
grant execute on function private.conversation_fields_waiting(uuid) to crm_app;
