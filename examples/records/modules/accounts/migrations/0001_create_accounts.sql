-- A person can belong to several tenants, so users and memberships are global by design.
-- fellow:global accounts_users
-- fellow:global accounts_memberships
create table accounts_users (
  id uuid primary key default gen_random_uuid(),
  email text not null unique check (email = lower(email)),
  name text not null,
  password_hash text not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table accounts_memberships (
  user_id uuid not null references accounts_users (id) on delete cascade,
  tenant_id uuid not null,
  roles text[] not null default '{}',
  created_at timestamptz not null default now(),
  primary key (user_id, tenant_id)
);
