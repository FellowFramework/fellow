-- What the references of a tenant point to: the tenant and the id, together.
-- Each one builds an index, and nobody writes to the table meanwhile: on a large one, migrate at a quiet hour.

alter table records_documents add unique (tenant_id, id);
