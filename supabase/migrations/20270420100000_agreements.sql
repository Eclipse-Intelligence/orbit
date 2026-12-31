set lock_timeout = '5s';

alter table crm.documents drop constraint if exists documents_kind;
alter table crm.documents add constraint documents_kind check (kind in ('proposal', 'nda', 'agreement'));

alter table crm.documents add column if not exists page_id uuid references crm.pages (id) on delete set null;

create index if not exists documents_page_idx on crm.documents (page_id) where page_id is not null;

reset lock_timeout;
