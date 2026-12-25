const tenantPolicy = (table: string) => `
alter table ${table} enable row level security;
alter table ${table} force row level security;
create policy tenant_isolation on ${table}
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
`

/** Tables owned by the framework itself (module id `fellow`). Applied before any module migration. */
export const CORE_MIGRATIONS: { name: string; sql: string }[] = [
  {
    name: '0001_sessions',
    sql: `
create table fellow_sessions (
  id_hash text primary key,
  subject text not null,
  tenant_id uuid,
  data jsonb not null default '{}',
  csrf text not null,
  created_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  expires_at timestamptz not null
);
create index fellow_sessions_subject_idx on fellow_sessions (subject);
create index fellow_sessions_expires_idx on fellow_sessions (expires_at);
`,
  },
  {
    name: '0002_notifications',
    sql: `
create table fellow_notifications (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null,
  recipient text not null,
  name text not null,
  title text not null,
  body text,
  data jsonb not null default '{}',
  read_at timestamptz,
  created_at timestamptz not null default now()
);
create index fellow_notifications_recipient_idx on fellow_notifications (tenant_id, recipient, created_at desc);
${tenantPolicy('fellow_notifications')}`,
  },
  {
    name: '0003_tenants',
    sql: `
-- fellow:global fellow_tenants
-- The tenant registry is read before a tenant context exists (status checks, domain resolution).
create table fellow_tenants (
  id uuid primary key default gen_random_uuid(),
  slug text not null unique,
  name text not null,
  status text not null default 'active' check (status in ('active', 'suspended')),
  domains text[] not null default '{}',
  limits jsonb not null default '{}',
  settings jsonb not null default '{}',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index fellow_tenants_domains_idx on fellow_tenants using gin (domains);
`,
  },
  {
    name: '0004_audit',
    sql: `
create table fellow_audit_log (
  id bigserial primary key,
  tenant_id uuid not null,
  actor text,
  action text not null,
  resource_type text,
  resource_id text,
  outcome text not null check (outcome in ('success', 'denied', 'failure')),
  ip text,
  request_id text,
  data jsonb not null default '{}',
  prev_hash text not null,
  hash text not null,
  created_at timestamptz not null default now()
);
create index fellow_audit_log_tenant_idx on fellow_audit_log (tenant_id, id desc);
create index fellow_audit_log_action_idx on fellow_audit_log (tenant_id, action, created_at desc);
${tenantPolicy('fellow_audit_log')}
-- Append-only: rows are never changed. Retention deletes go through fellow_audit_prune().
create function fellow_audit_immutable() returns trigger language plpgsql as $$
begin
  if tg_op = 'UPDATE' or current_setting('fellow.audit_prune', true) is distinct from 'on' then
    raise exception 'fellow_audit_log is append-only';
  end if;
  return old;
end $$;
create trigger fellow_audit_log_immutable before update or delete on fellow_audit_log
  for each row execute function fellow_audit_immutable();
`,
  },
  {
    name: '0005_quotas_flags',
    sql: `
create table fellow_quota_usage (
  tenant_id uuid not null,
  quota text not null,
  period text not null,
  used bigint not null default 0,
  updated_at timestamptz not null default now(),
  primary key (tenant_id, quota, period)
);
${tenantPolicy('fellow_quota_usage')}
-- fellow:global fellow_feature_flags
-- Flags are managed by operators; reads always filter by the current tenant.
create table fellow_feature_flags (
  flag text not null,
  tenant_id uuid,
  enabled boolean not null,
  rollout integer check (rollout between 0 and 100),
  updated_at timestamptz not null default now()
);
create unique index fellow_feature_flags_scope_idx on fellow_feature_flags (flag, coalesce(tenant_id, '00000000-0000-0000-0000-000000000000'));
`,
  },
  {
    name: '0006_sessions_global',
    sql: `-- fellow:global fellow_sessions
-- Sessions are resolved from the cookie hash before a tenant is known; the tenant comes from the row.
comment on table fellow_sessions is 'Global by design: looked up by id_hash before the tenant context exists.';
`,
  },
  {
    name: '0007_module_platform',
    sql: `-- fellow:global fellow_modules
-- fellow:global fellow_tenant_modules
-- fellow:global fellow_entitlements
-- Managed by operators (CLI); runtime reads always filter by the tenant of the verified identity.
create table fellow_modules (
  id text primary key,
  version text not null,
  status text not null default 'installed' check (status in ('installed', 'disabled', 'updating', 'uninstalled')),
  installed_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create table fellow_tenant_modules (
  tenant_id uuid not null,
  module text not null references fellow_modules (id) on delete cascade,
  status text not null check (status in ('active', 'suspended')),
  activated_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (tenant_id, module)
);
create table fellow_entitlements (
  tenant_id uuid not null,
  key text not null,
  expires_at timestamptz,
  source text,
  granted_at timestamptz not null default now(),
  primary key (tenant_id, key)
);
`,
  },
  {
    name: '0008_operations',
    sql: `-- fellow:global fellow_jobs
-- fellow:global fellow_events
-- fellow:global fellow_idempotency
-- fellow:global fellow_workflows
-- fellow:global fellow_workflow_steps
-- fellow:global fellow_workers
-- fellow:global fellow_errors
-- Operational tables are claimed by workers across tenants. Rows carry tenant_id and every handler,
-- step and listener runs inside the tenant context of the work, where module tables are protected by RLS.
create table fellow_jobs (
  id bigserial primary key,
  tenant_id uuid,
  queue text not null default 'default',
  name text not null,
  payload jsonb not null default '{}',
  envelope jsonb not null default '{}',
  status text not null default 'pending' check (status in ('pending', 'running', 'completed', 'dead', 'cancelled')),
  attempts integer not null default 0,
  max_attempts integer not null default 5,
  run_at timestamptz not null default now(),
  locked_by text,
  locked_until timestamptz,
  last_error text,
  idempotency_key text,
  created_at timestamptz not null default now(),
  finished_at timestamptz
);
create index fellow_jobs_ready_idx on fellow_jobs (queue, run_at) where status = 'pending';
create index fellow_jobs_running_idx on fellow_jobs (locked_until) where status = 'running';
create unique index fellow_jobs_idempotency_idx on fellow_jobs (name, idempotency_key) where idempotency_key is not null;

-- The event log: written in the emitter's transaction (transactional outbox); durable deliveries are jobs.
create table fellow_events (
  id uuid primary key,
  tenant_id uuid,
  name text not null,
  version integer not null,
  payload jsonb not null,
  request_id text,
  created_at timestamptz not null default now()
);
create index fellow_events_tenant_idx on fellow_events (tenant_id, created_at desc);

create table fellow_idempotency (
  scope text not null,
  key text not null,
  request_hash text not null,
  status text not null check (status in ('pending', 'done')),
  response_status integer,
  response_body text,
  response_type text,
  expires_at timestamptz not null,
  created_at timestamptz not null default now(),
  primary key (scope, key)
);

create table fellow_workflows (
  id uuid primary key,
  tenant_id uuid,
  name text not null,
  version integer not null,
  status text not null check (status in ('running', 'sleeping', 'waiting', 'completed', 'failed', 'cancelled')),
  input jsonb not null,
  output jsonb,
  error text,
  envelope jsonb not null default '{}',
  waiting_for text,
  wake_at timestamptz,
  deadline timestamptz,
  idempotency_key text,
  locked_until timestamptz,
  cancel_requested boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create unique index fellow_workflows_idempotency_idx on fellow_workflows (name, idempotency_key) where idempotency_key is not null;
create index fellow_workflows_status_idx on fellow_workflows (status, wake_at);
create table fellow_workflow_steps (
  workflow_id uuid not null references fellow_workflows (id) on delete cascade,
  step text not null,
  kind text not null check (kind in ('step', 'sleep', 'signal', 'compensation')),
  status text not null check (status in ('completed', 'waiting', 'failed')),
  output jsonb,
  error text,
  wake_at timestamptz,
  started_at timestamptz not null default now(),
  finished_at timestamptz,
  primary key (workflow_id, step)
);

create table fellow_workers (
  id text primary key,
  host text not null,
  queues text[] not null,
  started_at timestamptz not null default now(),
  heartbeat_at timestamptz not null default now()
);

create table fellow_errors (
  fingerprint text primary key,
  name text not null,
  message text not null,
  route text,
  location text,
  stack text,
  count integer not null default 1,
  last_request_id text,
  last_tenant_id uuid,
  first_seen timestamptz not null default now(),
  last_seen timestamptz not null default now()
);
`,
  },
  {
    name: '0009_api_keys',
    sql: `-- fellow:global fellow_api_keys
-- Service API keys are looked up by SHA-256 key_hash before a tenant context exists (like fellow_sessions);
-- creation, listing, rotation and revocation helpers always require and filter by the active tenant.
create table fellow_api_keys (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null,
  name text not null,
  prefix text not null,
  key_hash text not null unique,
  subject text not null,
  roles text[] not null default '{}',
  permissions text[] not null default '{}',
  created_by text,
  last_used_at timestamptz,
  expires_at timestamptz,
  revoked_at timestamptz,
  created_at timestamptz not null default now()
);
create index fellow_api_keys_tenant_idx on fellow_api_keys (tenant_id, created_at desc);
create index fellow_api_keys_expires_idx on fellow_api_keys (expires_at) where expires_at is not null;
comment on table fellow_api_keys is 'Global by design: looked up by key_hash before the tenant context exists.';
`,
  },
  {
    name: '0010_cache',
    sql: `-- fellow:global fellow_cache
-- The cache of FELLOW_CACHE=postgres. The key carries the tenant, as in the other cache stores. Unlogged: entries are
-- disposable, writes skip the WAL, and a database crash empties the table.
create unlogged table fellow_cache (
  key text primary key,
  value text not null,
  expires_at timestamptz
);
create index fellow_cache_expires_idx on fellow_cache (expires_at) where expires_at is not null;
`,
  },
  {
    name: '0011_search',
    // ASCII only, and the functions as text: a database that is not UTF8 reads the whole of it before it gets to the test.
    sql: String.raw`-- Text as people type it: without accents, capital letters, ligatures, full-width forms or repeated spaces, and
-- with the plain quotes and dashes of a keyboard in the place of the ones a word processor writes.
-- fellow_fold gives the comparable form of a text; fellow_search_text joins the fields of a row in it, up to 600
-- characters, because an index entry has a limit; fellow_words turns what was typed into one pattern per word, escaped
-- after folding, which is when a full-width % becomes a plain one. A database that went back to an earlier copy still has
-- them, and runs this again.
do $do$
declare
  version int := current_setting('server_version_num');
begin
  if current_setting('server_encoding') <> 'UTF8' then
    raise notice 'Fellow: this database is not UTF8, so it has no fellow_fold, fellow_search_text and fellow_words.';
    return;
  end if;
  execute format($fn$
    create or replace function fellow_fold(value text) returns text
      language sql immutable strict parallel safe
      return btrim(regexp_replace(%s(regexp_replace(normalize(
        case when value ~ '[\u0060\u00ad\u00b0\u00b4\u200b-\u200d\u2010-\u2014\u2018-\u201e\u2032\u2212\ufeff]' then
          translate(value,
            U&'\0060\00B4\2018\2019\201B\2032\201C\201D\201E\2010\2011\2012\2013\2014\2212\00B0\00AD\200B\200C\200D\FEFF',
            U&'\0027\0027\0027\0027\0027\0027"""------\00BA')
        else value end, nfkd),
        '[\u0300-\u036f]', '', 'g') collate %I), '\s\s+|[\t-\r]', ' ', 'g'))
  $fn$, variadic case
    when version >= 180000 then array['casefold', 'pg_unicode_fast']
    when version >= 170000 then array['lower', 'pg_c_utf8']
    else array['lower', 'default']
  end);
  execute $fn$
    create or replace function fellow_search_text(variadic fields text[]) returns text
      language sql immutable strict parallel safe
      return left(fellow_fold(left(array_to_string(fields, ' '), 600)), 600) collate "C"
  $fn$;
  execute $fn$
    create or replace function fellow_words(value text) returns text[]
      language sql immutable strict parallel safe
      return array(
        select '%' || regexp_replace(word, '([\\%_])', '\\\1', 'g') || '%'
        from regexp_split_to_table(fellow_fold(value), '\s+') as word
        where word <> ''
      )
  $fn$;
end
$do$;
`,
  },
  {
    name: '0012_operations',
    sql: `-- fellow:global fellow_backups
-- fellow:global fellow_alerts
-- fellow:global fellow_requests
-- For \`operations\` in app.ts: the copies \`fellow backup --due\` made, the episodes \`fellow work\` saw and told, and the
-- requests per minute that the web processes count, which are other processes than the one that reads the sum.
-- \`if not exists\`: a database that went back to an earlier copy still has them, and runs this again.
create table if not exists fellow_backups (
  id bigserial primary key,
  file text not null unique,
  -- The database that made it: one that was restored elsewhere has the records of the one it came from.
  database_id text,
  bytes bigint,
  sha256 text,
  started_at timestamptz not null default now(),
  finished_at timestamptz,
  verified_at timestamptz,
  removed_at timestamptz,
  error text
);
create table if not exists fellow_alerts (
  name text primary key,
  title text not null,
  detail text not null,
  action text not null,
  started_at timestamptz not null default now(),
  seen_at timestamptz not null default now(),
  notified_at timestamptz,
  -- Addresses that were told of this episode.
  told text[] not null default '{}',
  attempts integer not null default 0,
  next_attempt_at timestamptz not null default now()
);
create table if not exists fellow_requests (
  minute timestamptz primary key,
  requests integer not null,
  failures integer not null
);
-- A worker that stopped is not alive, and its last sign of life still counts for \`/__fellow/ready\`. watched_at is when it,
-- or one before it, last looked at the conditions of the alerts.
alter table fellow_workers add column if not exists stopped_at timestamptz, add column if not exists watched_at timestamptz;
`,
  },
]
