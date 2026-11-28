set lock_timeout = '3s';

do $$
begin
  if not exists (select 1 from pg_roles r where r.rolname = current_user and (r.rolsuper or r.rolbypassrls)) then
    raise exception 'Run this as a role that bypasses row-level security: the comment functions read crm.pages and crm.page_comments.';
  end if;
end;
$$;

alter table crm.page_comments add column if not exists from_visitor boolean generated always as (visitor_key_hash is not null) stored;

grant select (from_visitor) on crm.page_comments to authenticated, crm_agent;

create or replace function private.public_comments_list(p_value text, p_key_hash text)
returns table (id uuid, parent_id uuid, author_name text, body text, anchor jsonb, created_at timestamptz, edited_at timestamptz, resolved boolean, mine boolean, author_kind text)
language sql
stable
security definer
set search_path = ''
as $$
  select c.id, c.parent_id, c.author_name, c.body, c.anchor, c.created_at, c.edited_at,
    coalesce(r.resolved_at, c.resolved_at) is not null,
    p_key_hash is not null and c.visitor_key_hash is not null and c.visitor_key_hash = p_key_hash,
    case when c.visitor_key_hash is not null then 'visitor' else 'team' end
  from private.public_comment_page(p_value) pg
  join crm.page_comments c on c.page_id = pg.page_id and c.deleted_at is null
  left join crm.page_comments r on r.id = c.parent_id
  where c.parent_id is null or r.deleted_at is null
  order by c.created_at, c.id;
$$;

revoke all on function private.public_comments_list(text, text) from public;
grant execute on function private.public_comments_list(text, text) to crm_app;

reset lock_timeout;
