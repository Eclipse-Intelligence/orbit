create table if not exists crm.booking_page_views (
  id uuid primary key default gen_random_uuid(),
  booking_page_id uuid not null references crm.booking_pages (id) on delete cascade,
  workspace_id uuid not null references crm.workspaces (id) on delete cascade,
  user_id uuid not null references crm.profiles (id) on delete cascade,
  slug text not null,
  visitor_hash text,
  viewed_at timestamptz not null default now()
);

alter table crm.booking_page_views enable row level security;
alter table crm.booking_page_views force row level security;

drop policy if exists booking_page_views_select_owner on crm.booking_page_views;
create policy booking_page_views_select_owner on crm.booking_page_views
  for select to authenticated
  using (
    workspace_id in (select private.user_workspace_ids())
    and user_id = (select private.session_user_id())
  );

grant select on crm.booking_page_views to authenticated, crm_app;

create or replace function private.record_booking_page_view(
  p_booking_page_id uuid,
  p_visitor_hash text default null
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_page record;
begin
  select id, workspace_id, user_id, slug
    into v_page
    from crm.booking_pages
   where id = p_booking_page_id
     and enabled = true;

  if not found then
    return;
  end if;

  insert into crm.booking_page_views (
    booking_page_id,
    workspace_id,
    user_id,
    slug,
    visitor_hash
  ) values (
    v_page.id,
    v_page.workspace_id,
    v_page.user_id,
    v_page.slug,
    nullif(left(coalesce(p_visitor_hash, ''), 64), '')
  );
end;
$$;

revoke all on function private.record_booking_page_view(uuid, text) from public;
grant execute on function private.record_booking_page_view(uuid, text) to crm_app;

create index concurrently if not exists booking_page_views_user_viewed_idx
  on crm.booking_page_views (workspace_id, user_id, viewed_at desc);

create index concurrently if not exists booking_page_views_page_viewed_idx
  on crm.booking_page_views (booking_page_id, viewed_at desc);

create index concurrently if not exists tasks_workspace_owner_completed_idx
  on crm.tasks (workspace_id, owner_id, completed_at desc)
  where archived_at is null;

create index concurrently if not exists workflow_runs_workspace_owner_created_idx
  on crm.workflow_runs (workspace_id, owner_id, created_at desc)
  where not test and parent_run_id is null;

create index concurrently if not exists enrichment_lookups_workspace_created_idx
  on crm.enrichment_lookups (workspace_id, created_at desc);

create index concurrently if not exists data_usage_workspace_created_idx
  on crm.data_usage (workspace_id, created_at desc);
