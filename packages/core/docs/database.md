# Database

Explicit, parameterized SQL through `Bun.SQL` on **PostgreSQL 19** (including `pgvector/pgvector:pg19` for AI-native vector search). There is no ORM.

## Supported versions and requirements

| Component | Supported version | Notes |
|---|---|---|
| **PostgreSQL** | **PostgreSQL 19** (recommended default) | Earlier PostgreSQL releases supporting `FORCE ROW LEVEL SECURITY` (PG 14+) also work; CI and reference apps test PostgreSQL 19.0 |
| **pgvector** | **`pgvector` 0.8+ on PostgreSQL 19** (`pgvector/pgvector:pg19`) | Recommended image for AI-Agent-First applications needing vector embeddings + HNSW indexes inside the same RLS-protected database |
| **Database role** | `NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS` | Mandatory for application connections; `fellow doctor` and `/__fellow/ready` reject superuser / `BYPASSRLS` roles |
| **SQL driver** | Built-in `Bun.SQL` (**Bun >= 1.5**) | Zero external database drivers ([ADR 0016](adr/0016-keep-bun-sql.md)) |

```ts
import { sql, transaction, useTenant } from '@fellowframework/core'

const rows = await sql<Document>`select * from records_documents where tenant_id = ${useTenant()} and id = ${id}`

await transaction(async () => {
  await sql`update ...`   // every sql call in here, at any depth, joins the transaction
  await sql`insert ...`
})
```

Values in `${}` are always bound as parameters, never interpolated.

## pgvector and AI-native vector search

Because Fellow is **AI-Agent-First**, applications often combine structured business tables, full-text search, and vector embeddings without adding a separate vector database. Using the official `pgvector/pgvector:pg19` image keeps embeddings inside PostgreSQL 19 under the exact same transactional guarantees and **forced Row-Level Security** as the rest of your data.

**Install the extension as superuser, not in an application migration.** Application migrations run under your `NOSUPERUSER NOBYPASSRLS` role, so `create extension` fails with `permission denied` if placed inside `modules/<id>/migrations/`. Instead, install `vector` once as the database administrator:

- **Local Docker (`fellow new --stack`):** the generated `docker-compose.yml` uses `pgvector/pgvector:pg19` and runs `CREATE EXTENSION IF NOT EXISTS vector;` in `docker/postgres-init.sql` (which executes as `postgres` on first boot).
- **Production / managed Postgres:** run `CREATE EXTENSION IF NOT EXISTS vector;` once with your admin role before running `fellow migrate`.

Then create the tenant-scoped embeddings table in a module migration:

```sql
-- Assumes `CREATE EXTENSION IF NOT EXISTS vector;` was installed once as superuser (e.g. docker/postgres-init.sql).
create table knowledge_chunks (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null,
  document_id uuid not null,
  content text not null,
  embedding vector(1536) not null,
  created_at timestamptz not null default now()
);

alter table knowledge_chunks enable row level security;
alter table knowledge_chunks force row level security;
create policy tenant_isolation on knowledge_chunks
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

create index idx_knowledge_chunks_embedding
  on knowledge_chunks using hnsw (embedding vector_cosine_ops);
```

### Multi-tenant HNSW filtering (`hnsw.iterative_scan`)

In `pgvector`, a single HNSW index shared across tenants evaluates the `tenant_id` / RLS filter **after** traversing the graph — so a small tenant inside a large multi-tenant table can receive fewer than `limit` results with default HNSW settings. Enable **iterative index scans** (`pgvector` 0.8+) inside `transaction()` (or partition very large tables by tenant) when querying nearest neighbors:

```ts
const vectorLiteral = `[${queryEmbedding.join(',')}]`
const matches = await transaction(async () => {
  await sql`set local hnsw.iterative_scan = relaxed_order`
  return sql<{ id: string; content: string; distance: number }>`
    select id, content, (embedding <=> ${vectorLiteral}::vector) as distance
    from knowledge_chunks
    where tenant_id = ${useTenant()}
    order by embedding <=> ${vectorLiteral}::vector
    limit ${limit}
  `
})
```

Because `pgvector` runs inside PostgreSQL 19 with forced RLS, an agent query can never leak embeddings across tenants, and embeddings update atomically inside `transaction()` when records change. For zero-install CLI code retrieval (`fellow context`), see [ADR 0025](adr/0025-zero-install-semantic-search-strategy.md).

## Tenant isolation

Isolation is enforced twice:

1. In the query: scope by `tenant_id = ${useTenant()}`. `useTenant()` throws when there is no tenant.
2. In the database: row-level security. Each transaction sets `app.tenant_id` (transaction-local),
   and the table policy filters on it. A forgotten `WHERE` returns only the current tenant's rows;
   without a tenant context, nothing.

A tenant table must look like this (the generators write it for you):

```sql
create table records_documents (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null,
  ...
);
alter table records_documents enable row level security;
alter table records_documents force row level security;
create policy tenant_isolation on records_documents
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
```

`force` matters: without it the table owner bypasses the policy. Superusers and BYPASSRLS roles
always bypass it, so the application must connect with an ordinary role. `fellow doctor` verifies the role and
policies against the catalog, and `fellow schema [--table <name>]` (or the `fellow_schema` MCP tool) lets people and
agents inspect live tables, columns, indexes, foreign keys and RLS policies read-only without reading application rows.

Outside a request (scripts, jobs, tests) use `runAsTenant(tenantId, fn)`.

### Indexes under row-level security

PostgreSQL filters by the policy before any condition that could reveal a hidden row. So on a table with a policy it only
uses an index for operators marked `LEAKPROOF`, and the others are applied afterwards, row by row:

- **Used:** btree indexes, on equality, ranges and `order by`. Start them with `tenant_id`, which is what the policy
  compares: `(tenant_id, created_at desc)`.
- **Not used to filter:** GIN and GiST indexes for text search (`@@`), trigrams (`like '%x%'`), arrays (`&&`, `@>`), `jsonb`
  and shapes. No operator of theirs is `LEAKPROOF`, and only a superuser can mark one. The query still returns the right
  rows: it reads the tenant's and tests each. Every write pays for the index all the same.
- **Used to order:** an index that sorts by distance, as in `order by embedding <=> $1`.
- **Always enforced:** unique and exclusion constraints, whatever the policy says.

`fellow check` points out the indexes of the second kind (FW-SQL-003). In a table with few rows per tenant the search is fast
without them; drop them in a new migration.

## Migrations

Plain SQL files in `modules/<id>/migrations/NNNN_description.sql` (create one with `fellow make:migration <module> <name> [--global]`).

- `fellow migrate --dry-run` shows the plan; `fellow migrate` applies it; `fellow migrate:status` lists states.
- Order: module dependencies first, then file name. Each migration runs in its own transaction.
- Applied migrations are immutable: editing one is refused (checksum). Add a new migration instead.
- Destructive statements (`drop table`, `drop column`, `truncate`, `delete from`, column type changes)
  require `--allow-destructive`, which is a human decision.
- **Data migrations under RLS (`FW-MIG-006`):** migrations run without `app.tenant_id`, so a bare `UPDATE` or `DELETE`
  on a table with `FORCE ROW LEVEL SECURITY` silently matches zero rows. `fellow check` warns with `FW-MIG-006`;
  backfill tenant rows in a job/script via `listTenants()` + `runAsTenant()`, or iterate `fellow_tenants` calling
  `set_config('app.tenant_id', ..., true)` inside a `DO $$` block.
- **What the migration analysis reads:** the tenant check of `UPDATE` and `DELETE` (`FW-MIG-006`) skips the body of
  `create function` and `create procedure`, which runs later with the tenant of the caller; a `DO` block is read.
  Destructive statements (`FW-MIG-004`) are looked for everywhere, function bodies included, because a migration can
  call the function it creates. `truncate` as a trigger event or as a privilege is not one. Only statements
  written out are seen: RLS enabled through `execute format(...)` in a loop is not, so `FW-MIG-003` asks for the
  literal `alter table ... enable/force row level security`, unless `fellow check` finds the table protected in a
  database with the migrations applied.
- **A separate role for the application:** `fellow migrate` creates `fellow_migrations` only when it is missing, so a
  role with data privileges only (no `CREATE` on the schema) can run the application, the tests and `fellow doctor`
  on a database that another role migrated.
- **Rolling `ADD COLUMN` migrations:** `sql`, `query` and outer `transaction` automatically retry PostgreSQL `0A000`
  (`cached plan must not change result type`) when an existing connection holds a cached `SELECT *` plan across a live
  schema migration; explicit column lists remain recommended in production queries.
- A module creates only tables prefixed with its id, and no other module may reference them. Generators name the
  table `<module>_<English plural>`; `--table` on `make:entity` / `make:resource` sets another (`fellow docs cli`).
