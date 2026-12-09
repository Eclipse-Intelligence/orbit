set lock_timeout = '3s';

alter table crm.mcp_servers add column if not exists auth_kind text not null default 'token';
alter table crm.mcp_servers add column if not exists access_token_cipher text;
alter table crm.mcp_servers add column if not exists refresh_token_cipher text;
alter table crm.mcp_servers add column if not exists access_expires_at timestamptz;
alter table crm.mcp_servers add column if not exists refresh_lease_until timestamptz;
alter table crm.mcp_servers add column if not exists oauth_issuer text;
alter table crm.mcp_servers add column if not exists oauth_token_endpoint text;
alter table crm.mcp_servers add column if not exists oauth_client_id text;
alter table crm.mcp_servers add column if not exists oauth_client_secret_cipher text;
alter table crm.mcp_servers add column if not exists oauth_client_kind text;
alter table crm.mcp_servers add column if not exists oauth_auth_method text;
alter table crm.mcp_servers add column if not exists oauth_redirect_uri text;
alter table crm.mcp_servers add column if not exists oauth_resource text;
alter table crm.mcp_servers add column if not exists oauth_scope text;
alter table crm.mcp_servers add column if not exists needs_sign_in boolean not null default false;

alter table crm.mcp_servers drop constraint if exists mcp_servers_auth_kind;
alter table crm.mcp_servers add constraint mcp_servers_auth_kind check (auth_kind in ('token', 'oauth'));
alter table crm.mcp_servers drop constraint if exists mcp_servers_oauth_shape;
alter table crm.mcp_servers add constraint mcp_servers_oauth_shape check (
  auth_kind = 'token'
  or (
    token_cipher is null
    and oauth_token_endpoint is not null
    and oauth_client_kind in ('registered', 'own')
    and oauth_auth_method in ('none', 'client_secret_post', 'client_secret_basic')
  )
);

create table if not exists crm.mcp_sign_ins (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references crm.profiles (id) on delete cascade,
  state_hash text not null,
  verifier_cipher text not null,
  server_id uuid references crm.mcp_servers (id) on delete cascade,
  name text not null,
  url text not null,
  issuer text not null,
  iss_required boolean not null default false,
  token_endpoint text not null,
  client_id text not null,
  client_secret_cipher text,
  client_kind text not null,
  auth_method text not null,
  redirect_uri text not null,
  resource text not null,
  scope text,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null default now() + interval '15 minutes',
  constraint mcp_sign_ins_client_kind check (client_kind in ('registered', 'own')),
  constraint mcp_sign_ins_auth_method check (auth_method in ('none', 'client_secret_post', 'client_secret_basic')),
  constraint mcp_sign_ins_name_length check (char_length(btrim(name)) between 1 and 40),
  constraint mcp_sign_ins_url_length check (char_length(url) between 1 and 2000)
);

create unique index if not exists mcp_sign_ins_state on crm.mcp_sign_ins (state_hash);
create index if not exists mcp_sign_ins_user on crm.mcp_sign_ins (user_id, created_at);
create index if not exists mcp_sign_ins_server on crm.mcp_sign_ins (server_id);

alter table crm.mcp_sign_ins enable row level security;
alter table crm.mcp_sign_ins force row level security;

drop policy if exists mcp_sign_ins_owner on crm.mcp_sign_ins;
create policy mcp_sign_ins_owner on crm.mcp_sign_ins
  for all to authenticated
  using (user_id = (select private.session_user_id()))
  with check (user_id = (select private.session_user_id()));

revoke all on crm.mcp_sign_ins from anon, authenticated, crm_agent;
grant select, insert, delete on crm.mcp_sign_ins to authenticated;

reset lock_timeout;
