-- Runs once as superuser during container initialization.
-- Install pgvector as superuser (application migrations run under a non-superuser role).
CREATE EXTENSION IF NOT EXISTS vector;

-- Two roles, and no superuser, so that PostgreSQL enforces row-level security. The first owns the tables, and only
-- `fellow migrate` enters with it, which opens them to the second: the application reads and writes rows, and
-- cannot change what protects them.
CREATE ROLE "records_owner" LOGIN PASSWORD 'records_owner' NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
CREATE ROLE "records" LOGIN PASSWORD 'records' NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
ALTER DATABASE "records" OWNER TO "records_owner";
