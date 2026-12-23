set lock_timeout = '5s';

alter table crm.tasks add column if not exists parked_at timestamptz;
alter table crm.tasks add column if not exists back_on_reply boolean not null default false;
alter table crm.tasks add column if not exists reply_from text;
alter table crm.tasks add column if not exists follow_ups integer not null default 0;
alter table crm.tasks add column if not exists returned_at timestamptz;
alter table crm.tasks add column if not exists returned_on_reply boolean not null default false;

create or replace function private.task_park_clear()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_session uuid := (nullif(nullif(current_setting('request.jwt.claims', true), ''), '{}')::jsonb ->> 'sub')::uuid;
begin
  if tg_op = 'UPDATE' and new.contact_id is distinct from old.contact_id then
    new.returned_on_reply := false;
  end if;
  if new.status is distinct from 'waiting' or new.due_at is null then
    new.parked_at := null;
    new.back_on_reply := false;
  elsif tg_op = 'UPDATE' and (new.owner_id is distinct from old.owner_id or new.contact_id is distinct from old.contact_id) then
    new.back_on_reply := false;
  elsif tg_op = 'UPDATE' and new.back_on_reply and v_session is not null
    and (not old.back_on_reply or new.reply_from is distinct from old.reply_from)
    and v_session is distinct from coalesce(new.owner_id, new.created_by_user_id) then
    new.back_on_reply := false;
  end if;
  if not new.back_on_reply or new.parked_at is null then
    new.back_on_reply := false;
    new.reply_from := null;
  end if;
  return new;
end;
$$;

revoke all on function private.task_park_clear() from public;

drop trigger if exists tasks_park_clear on crm.tasks;
create trigger tasks_park_clear
  before insert or update on crm.tasks
  for each row when (new.parked_at is not null or new.back_on_reply or new.returned_on_reply)
  execute function private.task_park_clear();

create or replace function private.tasks_to_bring_back(p_day_end timestamptz, p_limit integer)
returns table (
  task_id uuid,
  workspace_id uuid,
  workspace_name text,
  user_id uuid,
  role text,
  email text,
  full_name text,
  replied_at timestamptz
)
language sql
stable
security definer
set search_path = ''
as $$
  select t.id, w.id, w.name, m.user_id, m.role, p.email, p.full_name, reply.at
  from crm.tasks t
  join crm.workspaces w on w.id = t.workspace_id
  join lateral (
    select candidate.user_id, candidate.role
    from (
      values
        (1, t.owner_id),
        (2, t.created_by_user_id),
        (3, (select o.user_id from crm.workspace_members o where o.workspace_id = t.workspace_id and o.role = 'owner' order by o.created_at limit 1))
    ) as wanted (rank, user_id)
    join crm.workspace_members candidate on candidate.workspace_id = t.workspace_id and candidate.user_id = wanted.user_id
    order by wanted.rank
    limit 1
  ) m on true
  left join crm.profiles p on p.id = m.user_id
  left join lateral (
    select msg.received_at as at
    from crm.mail_messages msg
    join crm.mail_folders f on f.id = msg.folder_id
    where t.back_on_reply
      and t.reply_from is not null
      and msg.user_id = m.user_id
      and msg.from_domain = split_part(t.reply_from, '@', 2)
      and lower(msg.from_email) = t.reply_from
      and not msg.is_draft
      and f.role not in ('sent', 'drafts', 'outbox', 'junk', 'trash')
      and msg.received_at > t.parked_at
      and (t.mail_thread_key is null or t.mail_thread_key = msg.source_id::text || '|' || msg.thread_key)
      and coalesce(msg.subject, '') !~* '^\s*(automatic reply|auto(matic)?[- ]?reply|autoreply|auto-response|out of (the )?office|ooo\M|away from (the )?office|i am away|i''m away|on leave|(accepted|declined|tentative|read|not read|canceled|cancelled):)'
    order by 1
    limit 1
  ) reply on true
  where t.parked_at is not null
    and t.completed_at is null
    and t.archived_at is null
    and (t.due_at < p_day_end or reply.at is not null)
  order by reply.at nulls last, t.due_at
  limit greatest(1, least(coalesce(p_limit, 200), 500))
$$;

revoke all on function private.tasks_to_bring_back(timestamptz, integer) from public;
grant execute on function private.tasks_to_bring_back(timestamptz, integer) to crm_app;

reset lock_timeout;

create index concurrently if not exists tasks_parked_idx on crm.tasks (due_at) where parked_at is not null;
