-- drop table commented_out;
create table invoices (
  id uuid primary key,
  tenant_id uuid not null
);
create table billing_settings (key text primary key);
drop table legacy_invoices;
