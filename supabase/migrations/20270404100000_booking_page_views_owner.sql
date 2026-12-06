set lock_timeout = '5s';

drop policy if exists booking_page_views_select_owner on crm.booking_page_views;
create policy booking_page_views_select_owner on crm.booking_page_views
  for select to authenticated
  using (user_id = (select private.session_user_id()));

reset lock_timeout;
