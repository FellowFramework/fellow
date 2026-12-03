create table sales_orders (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null
);
alter table sales_orders enable row level security;
alter table sales_orders force row level security;
