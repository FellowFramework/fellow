# ADR 0050: `fellow check` reads the whole system

**Status:** accepted. **Preview** until the release candidate ([ADR 0049](0049-beta-with-validations-to-do.md)).
**Date:** 2026-12-24.

## Context

The rules of `fellow check` look at one declaration at a time: a route contract, a manifest, a migration. What still
reached production sat between them:

- a query names a column that a migration renamed: TypeScript does not read SQL;
- `sql<{ total: number }>` promises a number and PostgreSQL returns text: the type is a claim nobody compares;
- a route without a tenant calls a service, which calls another, which reads a table under forced row-level security.
  Each file is right; together they return nothing, or fail;
- an index that row-level security leaves unused, paid for on every write;
- a release removes a job, or changes its payload, while the queue still holds work written by the previous one.

## Decision

1. **Two halves that meet in plain data.** The CLI reads the code through the TypeScript 7.1 API (ADR 0042) and lists the
   queries, the row type each one promises and what every route, page, schedule, job and workflow reaches.
   `@fellowframework/core/project` takes that list to the database. Neither half knows how the other works.
2. **PostgreSQL judges the SQL.** Each query is prepared and planned, not executed, in a read-only session. There is no SQL
   grammar in Fellow to fall behind the server's. Two details decide whether the answer is the one production gives:
   - the parameters are declared with the types the Bun driver sends. It sends a type for a boolean, a number and a
     bigint, and lets PostgreSQL infer the rest, so `$1 + $2` is accepted with numbers and refused without types;
   - the plan is asked for too. `on conflict (email)` without a unique index on `email` is accepted by `PREPARE` and
     refused by the planner.

   A query it refuses is an error from the start (FW-SQL-001): it cannot work.
3. **Row types are compared with the columns PostgreSQL returns** (FW-SQL-002). The columns come from the query itself,
   with `limit 0`. The compiler says which values the type accepts: narrowing `text` to a union of literals or to a
   branded type is fine, calling a `timestamptz` a `string` is not. The fields of an entity are compared with its table
   (FW-ENTITY-002), and accused only when nothing in the module gives them a value: a column, a name in a query
   (`rules_json as rules`) or an object the code builds.
4. **Calls are followed to the tables** (FW-ROUTE-013), across files, public APIs, jobs, workflows and events. The compiler
   resolves the names, so a renamed import, a namespace, a re-export, a method or a dynamic import lead to the same
   function. What is handed to `runAsTenant`, `runAsServedTenant`, `runWithEnvelope` or `runWithContext` runs inside a
   tenant, and so does what is handed to a function that hands it to one of them.
5. **Indexes are judged by the catalog, not by a plan** (FW-SQL-003). Under row-level security PostgreSQL puts in an
   index condition only operators marked `LEAKPROOF`, whatever the size of the table. An index with none is not used to
   filter. Unique and exclusion indexes are left out, because they enforce a rule, and so are the ones that order by
   distance.
6. **Work that is already queued is compared with the code** (FW-JOB-002, FW-JOB-003). `fellow migrate` runs the same rule,
   because it talks to the production database before the new release takes over.
7. **What was not verified is said.** The rules need TypeScript 7.1, a reachable database and its migrations applied. When
   one is missing, or `tsconfig.json` leaves out a file of a module, the result names what was left out and why, in the
   text and in `data.system.notVerified`. It is never a warning: `--strict` would fail a new clone for a reason that is
   not in the code.
8. **When in doubt, no accusation.** A refusal about types, in a query with a value of type `any`, may be about the value.
   It is counted as not verified, and so is a refusal that depends on the moment: a lock, a timeout, a missing privilege.
9. **The catalog corrects the static rules.** FW-MIG-003 no longer accuses a table whose row-level security was turned on by a
   loop, once the database shows it is protected.

## Alternatives refused

- **A SQL parser of our own.** It would refuse valid SQL and accept invalid SQL, one release behind PostgreSQL. Fellow only
  finds the clauses it needs to ask its question; a mistake there makes the question fail, and accuses nobody.
- **Generating row types from the database.** It removes FW-SQL-002 at the price of a generated file per query and a
  different way to write SQL ([ADR 0014](0014-agent-first-code-principles.md)).
- **Running the queries with sample data.** Slower, and it would need data for every branch.
- **Following names instead of symbols.** A first version did it, and lost every import with another name.
- **Failing without a database.** A new clone and a CI job without services would fail for a reason that is not in the
  code.
- **A separate command.** The people and agents who need it already run `fellow check`.

## Honest limits

- SQL put together at run time and passed to `query(text)` is counted, not checked. Queries sent by another client, such as
  a second database connection, are not seen.
- A function chosen at run time (a map of handlers, a conditional) is followed where it is named, not where it is called.
- Nullability is not compared: PostgreSQL does not say which columns of a result may be null.
- The bodies of functions and triggers in the database are not read.
- It checks the database it can reach, usually the developer's. Only `fellow migrate` looks at the production queue.
- A database that answers slowly is asked for 15 seconds, and the queries left are said to be unverified.
- There is no way to silence one of these warnings in one place. If the false alarms of real applications show it is
  needed, it comes before any of them becomes an error.

## Conditions for reassessment

- A warning here becomes an error, or leaves, before the release candidate, according to the false alarms counted on real
  applications.
- `fellow check` becomes noticeably slower on a large application: the code half and the database half can run apart.
