set lock_timeout = '3s';

alter table crm.ai_companion_jobs add column if not exists background jsonb;
alter table crm.ai_companion_jobs add column if not exists interrupt_at timestamptz;

alter table crm.ai_companion_jobs drop constraint if exists ai_companion_jobs_background_shape;
alter table crm.ai_companion_jobs add constraint ai_companion_jobs_background_shape
  check (background is null or (jsonb_typeof(background) = 'object' and octet_length(background::text) <= 65536));

grant update (background, interrupt_at) on crm.ai_companion_jobs to authenticated;
