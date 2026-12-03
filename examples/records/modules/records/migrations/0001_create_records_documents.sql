-- Entity records.document. Owned by module "records".
create table records_documents (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null,
  title text not null,
  summary text,
  status text not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index records_documents_tenant_created_idx on records_documents (tenant_id, created_at desc);

-- Tenant isolation enforced by the database, including for the table owner.
alter table records_documents enable row level security;
alter table records_documents force row level security;

create policy tenant_isolation on records_documents
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
