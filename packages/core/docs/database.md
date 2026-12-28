# Database

Explicit, parameterized SQL through `Bun.SQL` on **PostgreSQL 19** (including `pgvector/pgvector:pg19` for AI-native vector search). There is no ORM.

## Supported versions and requirements

| Component | Supported version | Notes |
|---|---|---|
| **PostgreSQL** | **PostgreSQL 19 or newer** | `fellow migrate`, `fellow work` and `fellow doctor` stop on an older one with exit code 3, and `/__fellow/ready` fails ([ADR 0063](adr/0063-postgresql-19-and-newer.md)) |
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

## One at a time: `lock()`

Two requests that read the same rows and then write what follows from them write the same thing twice: the next number of a series, the last seat of a room. A unique index refuses the second one. `lock()` makes it wait, and then read what
the first one wrote (*Preview*):

```ts
import { lock, sql, transaction, useTenant } from '@fellowframework/core'

await transaction(async () => {
  await lock('protocol-number')
  const [last] = await sql<{ n: number }>`select coalesce(max(number), 0) as n from records_protocols`
  await sql`insert into records_protocols (tenant_id, number, title) values (${useTenant()}, ${last!.n + 1}, ${title})`
})
```

- **It holds until the transaction ends,** by commit or by an error, so there is nothing to release. Outside `transaction()` it is refused (`db.lock_without_transaction`): PostgreSQL would let go of it at once, and nobody would wait.
- **The key is of the tenant.** Another tenant does not wait. For a table that all of them share: `lock('price-table', { allTenants: true })`.
- For periods that may not overlap (a room, a shift), let the database refuse: `unique (tenant_id, room_id, period without overlaps)`, with `period` a `tstzrange`. It takes the extension `btree_gist`, installed once by the administrator.
- To change a row that exists, `select … for update` locks only that row. `lock()` is for what is not there yet.
- Keep the transaction short: whoever waits keeps a connection, and waits as long as it takes, or up to `FELLOW_DB_QUERY_TIMEOUT_MS` when it is set (503 `db.timeout`). More than one lock is taken always in the same order, or PostgreSQL ends one
  of the transactions.

## pgvector and AI-native vector search

Because Fellow is **AI-Agent-First**, applications often combine structured business tables, full-text search, and vector embeddings without adding a separate vector database. Using the official `pgvector/pgvector:pg19` image keeps embeddings inside PostgreSQL 19 under the exact same transactional guarantees and **forced Row-Level Security** as the rest of your data.

**Install the extension as superuser, not in an application migration.** Application migrations run under your `NOSUPERUSER NOBYPASSRLS` role, so `create extension` fails with `permission denied` if placed inside `modules/<id>/migrations/`. Instead, install `vector` once as the database administrator:

- **Local Docker (`fellow new --stack`):** the generated `docker-compose.yml` uses `pgvector/pgvector:pg19` and runs `CREATE EXTENSION IF NOT EXISTS vector;` in `docker/postgres-init.sql` (which executes as `postgres` on first boot).
- **Production / managed Postgres:** run `CREATE EXTENSION IF NOT EXISTS vector;` once with your admin role before running `fellow migrate`.

Then create the tenant-scoped embeddings table in a module migration:

```sql
-- Assumes `CREATE EXTENSION IF NOT EXISTS vector;` was installed once as superuser (e.g. docker/postgres-init.sql).
create table knowledge_chunks (
  id uuid primary key default uuidv7(),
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

## What PostgreSQL 19 does for you

| To | Write |
|---|---|
| Give a row its id | `id uuid primary key default uuidv7()`. The ids of a moment stay together, so the index of 3 million rows had 25% less to keep. **The id tells when the row was made:** where that is not to be known, use `gen_random_uuid()` |
| Know what a write changed | `update … returning old.status, new.status`, with no `select` before. `sql<Row>` is checked with them too |
| Create a row, or read the one that is there | `insert … on conflict (tenant_id, code) do select returning *`: one query, and no empty answer. `do select for update` locks it |
| Keep a period free | `unique (tenant_id, room_id, period without overlaps)` |
| Compute a column when it is read | `total numeric generated always as (price * quantity)`. It keeps nothing on disk, and takes no index: for one, add `stored` |

## Tenant isolation

Isolation is enforced twice:

1. In the query: scope by `tenant_id = ${useTenant()}`. `useTenant()` throws when there is no tenant.
2. In the database: row-level security. Each transaction sets `app.tenant_id` (transaction-local),
   and the table policy filters on it. A forgotten `WHERE` returns only the current tenant's rows;
   without a tenant context, nothing.

A tenant table must look like this (the generators write it for you):

```sql
create table records_documents (
  id uuid primary key default uuidv7(),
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

### References that stay in the tenant

**PostgreSQL looks up a foreign key without row-level security.** With `references records_folders (id)`, a document of one tenant may point to a folder of another one: the insert is accepted, which tells that the id exists, and with
`on delete cascade` whoever deletes the folder deletes the document of the other tenant. A reference between two tables of a tenant carries the tenant:

```sql
create table records_folders (id uuid primary key default uuidv7(), tenant_id uuid not null, name text not null, unique (tenant_id, id));
create table records_documents (
  id uuid primary key default uuidv7(),
  tenant_id uuid not null,
  folder_id uuid,
  foreign key (tenant_id, folder_id) references records_folders (tenant_id, id) on delete set null (folder_id)
);
```

`set null (folder_id)` empties only that column: without the name, it would empty `tenant_id` too. `fellow check` points out the others (FW-SQL-008, *Preview*), and `fellow fix --id FW-SQL-008` changes them.

**The best time is before the migration runs.** `fellow check` reads the reference in the text of the migration, also without a database, and `fellow fix` writes it again in the same file. After the migration ran, its file is never edited: `fellow fix` writes
new ones, and those lock the tables while PostgreSQL checks the rows.

**In a table that has rows, a new foreign key checks none of them.** `force row level security` holds for the check as well: PostgreSQL sees no rows, and calls the constraint valid. The same goes for `validate constraint`. The migrations that `fellow fix` writes take
`force` off the two tables and put it back before they end, so a row that points to another tenant stops them, and the error says which. Do the same in the ones you write:

```sql
alter table records_folders no force row level security;
alter table records_documents no force row level security;
alter table records_documents add constraint records_documents_folder foreign key (tenant_id, folder_id) references records_folders (tenant_id, id);
alter table records_folders force row level security;
alter table records_documents force row level security;
```

Nobody uses the tables until it ends: 0.4 seconds for a reference in 3 million rows, on one computer. When a migration takes `force` off and does not put it back, it waits for a person, like one that destroys data (FW-MIG-004).

**Index incoming foreign keys.** PostgreSQL does not create an index on referencing columns automatically, and checks foreign keys without row-level security. Without a valid non-partial `btree` index (or single-column `hash` index) whose leading key columns cover the foreign key columns, deleting or updating a referenced parent row scans the child table sequentially (and cascades/sets null across it). `fellow check` warns with **FW-SQL-011** (*Preview*), and `fellow fix --id FW-SQL-011` writes a `NNNN_foreign_key_indexes.sql` migration per owning module. For tables intentionally kept tiny, answer the warning with `-- fellow:allow FW-SQL-011 <reason>`.

### Views

A view reads with the rights of its owner. When the owner is a superuser or has `BYPASSRLS`, as an administrator who runs the migrations, the view shows the rows of every tenant. Create it with `create view … with (security_invoker = true)`. A materialized view has no policies at all:
keep that result in a table with `tenant_id`. `fellow check` points out both (FW-SQL-009, *Preview*).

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

## Search

**Preview** until the release candidate ([ADR 0052](adr/0052-intent-declared.md)). An entity says which text fields people
search by, and Fellow writes the rest:

```bash
fellow make:search records.document --fields title,summary
fellow migrate
```

The entity gets `search: ['title', 'summary']`, the field people start typing first. The other files are a migration,
`services/documents.search.ts`, the route `GET /api/records/documents/search?q=&match=` and its test. "joao" finds "João",
"olho d'agua" finds "Olho d’Água", and "lei n° 5" finds "Lei nº 5".

| `match` | Finds | With 100 thousand rows per tenant |
|---|---|---|
| `words` (default) | Every word typed, in any order and in any part of the text. The most recent first | 20 to 30 ms (0.2 s with one million), and up to twice that when many rows changed since the last vacuum: it reads all the entries of the tenant in the index |
| `start` | What starts with the text typed, in alphabetical order, to complete a field | 0.2 ms: it goes to the place in the index |

Those times are of `benchmarks/search`: 20 tenants, 2 million rows, PostgreSQL 19 on one computer. In the same table an
`ilike '%…%'` written by hand took 0.6 ms for a word that many recent rows have and 170 ms for one that few have, because it
reads the rows by date until it fills a page. It does not find "João" by "joao" either.

- **What does not matter:** accents, capital letters, ligatures, full-width forms, repeated spaces, and the quotes and dashes
  of a word processor. Punctuation does: "12345" does not find "12.345". `ß` is `ss`.
- **What it is not:** a search of long texts. It looks at the first 600 characters of the fields together, does not know
  that "licenses" is the plural of "license", and does not rank.
- **How it works:** PostgreSQL keeps a column, `search_text`, and a btree index that starts with the tenant. `like` is not
  `LEAKPROOF` (above), so `words` reads every entry of the tenant, from the index without the table; the comparison of
  `start` is, so it uses the index to the end. `fellow_fold`, `fellow_search_text` and `fellow_words` are functions
  `fellow migrate` creates with the tables of the framework, in databases whose encoding is UTF8.
- **`select *` brings the column as well.** The contract drops it from the answer, but it was read: a list of 20 rows of the
  reference application was 3% slower. The queries of the search name their columns; do the same in your lists.
- **On a table that has rows,** the migration rewrites it, and it stays locked: 37 seconds for those 2 million rows. Migrate
  at a quiet hour.
- **To search by other fields,** run `make:search` again with `--fields`. It writes a migration that changes the column.
- `fellow check` says when the database does not keep what the entity declares (FW-ENTITY-003).

A table without `tenant_id` takes the same column and queries, written by hand:

```sql
alter table places_cities
  add column search_text text collate "C" generated always as (fellow_search_text(name)) stored;
create index places_cities_search_idx on places_cities (search_text) include (id);
-- fellow:vacuum places_cities
```

```ts
// Every word, and then the beginning.
await sql<City>`select id, name from places_cities where search_text like all ((select fellow_words(${text}))::text[]) order by name limit 20`
await sql<City>`select id, name from places_cities where search_text >= fellow_fold(${text}) and search_text < fellow_fold(${text}) || chr(1114111) order by search_text limit 20`
```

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
  call the function it creates. `truncate` as a trigger event or as a privilege is not one. RLS
  enabled in a loop (`foreach t in array array['notes_notes', 'notes_tags'] loop execute format(...)`) is read when the
  migration writes the names of the tables. When a query finds them, `FW-MIG-003` asks for the literal `alter table ...
  enable/force row level security`, unless `fellow check` finds the table protected in a database with the migrations applied.
- **A separate role for the application:** `fellow migrate` creates `fellow_migrations` only when it is missing, so a
  role with data privileges only (no `CREATE` on the schema) can run the application, the tests and `fellow doctor`
  on a database that another role migrated.
- **Rolling `ADD COLUMN` migrations:** `sql`, `query` and outer `transaction` automatically retry PostgreSQL `0A000`
  (`cached plan must not change result type`) when an existing connection holds a cached `SELECT *` plan across a live
  schema migration; explicit column lists remain recommended in production queries.
- **`-- fellow:vacuum <table>`** in a migration (*Preview*): after the commit, `fellow migrate` runs `vacuum (analyze)` on the
  table. Use it when the migration rewrites a table (a stored column, another type): until a vacuum PostgreSQL does not
  read an index without the table, and the automatic one waits for a fifth of the rows to change.
- **A table in use:** a migration waits 5 seconds for a table that another transaction holds, lets the queries that came after it pass, and tries again, 12 times. Without that, one forgotten transaction stops the application for as long as it lasts. The log says which one is the oldest
  (`migrations.table_in_use`).
- **`not null` in a large table:** `alter table … add constraint … not null title not valid` in one migration and `alter table … validate constraint …` in the next one. The table is not locked while PostgreSQL reads it, and this check, unlike the one of a foreign key, reads every row.
- A module creates only tables prefixed with its id, and no other module may reference them. Generators name the
  table `<module>_<English plural>`; `--table` on `make:entity` / `make:resource` sets another (`fellow docs cli`).
