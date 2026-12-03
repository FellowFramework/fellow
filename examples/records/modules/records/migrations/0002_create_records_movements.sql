-- Routing history of records documents. Owned by module "records".
create table records_movements (
  id bigserial primary key,
  tenant_id uuid not null,
  document_id uuid not null references records_documents (id),
  from_status text,
  to_status text not null,
  note text,
  actor text,
  created_at timestamptz not null default now()
);

create index records_movements_document_idx on records_movements (tenant_id, document_id, id);

alter table records_documents add column routing_workflow_id uuid;

alter table records_movements enable row level security;
alter table records_movements force row level security;

create policy tenant_isolation on records_movements
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
