-- A reference carries the tenant: PostgreSQL looks up a foreign key without row-level security.
-- `no force` until the end of this migration, so that the rows already there are checked: with it, PostgreSQL sees none of
-- them and calls the constraint valid. A row that points to another tenant stops the migration, and the error says which.
-- Nobody uses these tables meanwhile: on large ones, migrate at a quiet hour.

alter table records_movements no force row level security;
alter table records_documents no force row level security;
alter table records_movements drop constraint records_movements_document_id_fkey, add constraint records_movements_document_id_fkey foreign key (tenant_id, document_id) references records_documents (tenant_id, id);
alter table records_movements force row level security;
alter table records_documents force row level security;
