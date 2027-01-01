set lock_timeout = '5s';

do $$
begin
  if not exists (
    select 1 from information_schema.columns
    where table_schema = 'crm' and table_name = 'workspace_brands' and column_name = 'logo'
  ) then
    alter table crm.workspace_brands add column logo text;
    insert into crm.workspace_brands (workspace_id, logo)
    select distinct on (t.workspace_id) t.workspace_id, t.settings->>'logo'
    from crm.document_templates t
    where t.settings->>'logo' ~ '^data:image/png;base64,[A-Za-z0-9+/]+=*$'
      and char_length(t.settings->>'logo') <= 300000
    order by t.workspace_id, (t.status = 'active') desc, t.updated_at desc
    on conflict (workspace_id) do update set logo = excluded.logo;
  end if;
end
$$;

alter table crm.workspace_brands drop constraint if exists workspace_brands_logo_png;
alter table crm.workspace_brands add constraint workspace_brands_logo_png
  check (logo is null or (char_length(logo) <= 300000 and logo ~ '^data:image/png;base64,[A-Za-z0-9+/]+=*$'));

grant insert (logo) on crm.workspace_brands to authenticated;
grant update (logo) on crm.workspace_brands to authenticated;
grant select (logo) on crm.workspace_brands to crm_agent;

reset lock_timeout;
