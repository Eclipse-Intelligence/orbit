create or replace function private.stale_chat_files(p_limit integer)
returns table (id uuid)
language plpgsql
security definer
set search_path = ''
as $$
begin
  return query
  select s.id from crm.chat_files s
  where s.message_id is null
    and s.created_at < now() - interval '1 day'
  order by s.created_at
  limit greatest(1, least(p_limit, 200));
end;
$$;

revoke all on function private.stale_chat_files(integer) from public;
grant execute on function private.stale_chat_files(integer) to crm_app;

create or replace function private.drop_stale_chat_files(p_ids uuid[])
returns table (id uuid)
language plpgsql
security definer
set search_path = ''
as $$
begin
  return query
  delete from crm.chat_files f
  where f.id = any (p_ids)
    and f.message_id is null
    and f.created_at < now() - interval '1 day'
  returning f.id;
end;
$$;

revoke all on function private.drop_stale_chat_files(uuid[]) from public;
grant execute on function private.drop_stale_chat_files(uuid[]) to crm_app;

create or replace function private.stale_email_attachments(p_limit integer)
returns table (id uuid)
language plpgsql
security definer
set search_path = ''
as $$
begin
  return query
  select s.id from crm.email_attachments s
  where s.created_at < now() - interval '1 day'
    and not exists (select 1 from crm.mail_drafts d where d.user_id = s.user_id and s.id = any (d.attachments))
  order by s.created_at
  limit greatest(1, least(p_limit, 200));
end;
$$;

revoke all on function private.stale_email_attachments(integer) from public;
grant execute on function private.stale_email_attachments(integer) to crm_app;

create or replace function private.drop_stale_email_attachments(p_ids uuid[])
returns table (id uuid)
language plpgsql
security definer
set search_path = ''
as $$
begin
  return query
  delete from crm.email_attachments a
  where a.id = any (p_ids)
    and a.created_at < now() - interval '1 day'
    and not exists (select 1 from crm.mail_drafts d where d.user_id = a.user_id and a.id = any (d.attachments))
  returning a.id;
end;
$$;

revoke all on function private.drop_stale_email_attachments(uuid[]) from public;
grant execute on function private.drop_stale_email_attachments(uuid[]) to crm_app;
