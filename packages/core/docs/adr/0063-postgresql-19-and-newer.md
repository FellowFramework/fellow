# ADR 0063: PostgreSQL 19 and newer

- Status: accepted
- Date: 2026-12-26
- Completes: [ADR 0050](0050-check-reads-the-whole-system.md) (the rules that read the database), [ADR 0043](0043-bun-1-5-minimum.md) (one version of the runtime)

## Context

Fellow was built and tested on PostgreSQL 19, and its pages said that 14 and newer "also work". Nobody tested that. The promise had a price: a second way to restore a copy, a second way to change a generated column, a grant written by version, and documents
that could not teach what 17, 18 and 19 brought.

Reading what is new in PostgreSQL for what it gives to isolation, we tried the opposite too: what does forced row-level security not protect? On PostgreSQL 19.0, with a role that is neither a superuser nor `BYPASSRLS`:

1. **A foreign key goes around it.** `references folders (id)` accepts the folder of another tenant. With `on delete cascade`, one tenant that deleted its folder deleted the document of the other one, with row-level security forced on both tables.
2. **A foreign key added to a table that has rows checks none of them.** The check runs as the owner, who sees no rows without a tenant. Over 3 million rows and one that pointed to another tenant, PostgreSQL said `convalidated = true`.
3. **A view of an administrator shows the rows of everybody,** and so does every materialized view.
4. **A migration could take the isolation of a table off** and nobody was asked. A second policy with `using (true)` opened the table, and `fellow doctor` went on saying that it was isolated.
5. **A migration that waits for a table stops the application:** what comes after it waits in the same queue, for as long as one forgotten transaction lasts.

## Decision

1. **PostgreSQL 19 is the minimum.** `fellow migrate`, `fellow work` and `fellow doctor` stop on an older one, before they change anything, with exit code 3. `/__fellow/ready` fails. The second ways are gone.
2. **Three rules more,** warnings: a reference between tables of a tenant that does not carry the tenant (FW-SQL-008), a view over them that does not read with the rights of whoever asks (FW-SQL-009), a constraint that PostgreSQL does not hold (FW-SQL-010).
3. **`fellow fix --id FW-SQL-008` writes the migrations.** They take `force` off the tables involved, make the reference, and put it back, in one transaction. PostgreSQL then checks the rows already there, and one that points to another tenant stops the migration with its ids.
4. **What takes isolation off waits for a person,** as what destroys data does (FW-MIG-004): `disable` and `no force row level security`, a policy dropped and not written again, a policy that does not look at the tenant (PostgreSQL adds the policies of a table up with `or`), a role that sees everything. Put back in the same migration, it does not.
   `merge … then delete` destroys data, and now says so.
5. **A migration waits 5 seconds for a table, and lets the others pass** before it tries again, 12 times.
6. **New tables have `uuidv7()` ids.** The tables of the framework stay as they are, and the ids of tenants and API keys stay random.
7. **The checker reads `returning old.…, new.…`,** so the row type of such a query is compared like the others.

## Consequences

- This is the one change of the beta that takes something away. A database older than 19 has to be upgraded before the application is (`fellow docs upgrading`).
- There is no new migration of the framework: a database that this version migrated also serves the version before it.
- `FW-SQL-008` speaks of designs that work every day, and may say it many times in an application that began before it. It says so once per reference, and one command answers all of them.
- `uuidv7()` tells when a row was made. The documentation says so beside the example.
- Measured on one computer, with writes going to disk, 3 million rows: the index of the ids 25% smaller. The time to insert varied more between rounds than between the two kinds of id, so nothing is said of speed.

## Completed in 1.0.0-beta.19

FW-SQL-008 asked only the catalog, so the answer came after the migration had run, when the correction already took two migrations and a lock. Applications had written dozens of such references by hand, and all of them could have been one line. The rule now also reads the text of the migrations when the
database does not have them yet, and `fellow fix` mends the reference in the file. Compared with the catalogs of four applications, the text gave the same 158 foreign keys, and none too many. When the database has every migration, the catalog alone answers.
It stays a warning: a rule of the beta does not become an error here ([ADR 0050](0050-check-reads-the-whole-system.md)).

## Alternatives

- **To validate the reference in a second migration, without a lock,** as is done for a table without row-level security. It was the first version of the fix, and it validated nothing: see 2 above.
- **To read the tenants from `fellow_tenants` and check one at a time.** A tenant that left the registry keeps its rows, and they would not be read.
- **To change the ids that exist to `uuidv7()`.** An id that changes breaks the links that were sent with it.
- **`GRAPH_TABLE`, `FOR PORTION OF` and the functions that print the definition of a table.** They were announced for 19 and are not in 19.0.
- **Indexes on virtual columns.** PostgreSQL 19 does not have them, so the column of the search stays stored.
