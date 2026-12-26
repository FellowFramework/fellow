# ADR 0058: Locks that hold while the application runs

- Status: accepted (*Preview*)
- Date: 2026-12-26
- Changes: [ADR 0036](0036-pre-auth-rate-limits-service-api-keys-and-production-openapi.md) (what an API key enters)

## Context

Fellow checked who comes in and what the code says. Five things were still open after that, all of them found by reading applications in
production:

1. **A role lasted as long as the session.** Roles were saved by the sign-in. Whoever left an organization kept what they could do for up to
   eight hours.
2. **An API key entered every route that asks only for a login.** A key made with one permission is an identity, and `access: 'authenticated'`
   takes any. One application had 55 of these routes, and one of them creates keys.
3. **A change and the record of who made it were two transactions.** When the second failed, the change stayed and a line of log said so.
4. **The role of the application owned its tables.** Row-level security and the trigger that keeps the audit trail are there because the code
   asks for them, and the owner can take them away.
5. **The limit of the sign-in counted the address.** Five attempts a minute for one person are five for a whole building.

## Decision

1. **`session.current` in `app.ts`** is asked on every request with a session, and what it answers stands for what the sign-in saved. `null` ends the
   session. An open stream (a channel, the operations dashboard) asks the same every minute, and ends. `maxSeconds` lets a session go on
   while it is used, up to a limit, and `recentSignIn(seconds)` asks for a new sign-in before what deserves it.
2. **`apiKeyBearer({ permissionsOnly: true })`:** a key enters only where the contract names a permission. FW-ROUTE-017 says when an application
   has routes or channels that a key enters without one, and `false` answers it.
3. **`atomic: true` in a route** runs the handler, its `audit` and the answer kept for a retry in one transaction, and an answer from 400 on undoes
   it. With `atomicAudit` in `app.ts`, an `audit()` inside a transaction belongs to it. What is refused or failed is still recorded apart, or it
   would disappear with the transaction. FW-ROUTE-018 says where an application that wants this left a change apart.
4. **`FELLOW_MIGRATE_DATABASE_URL`** is a second role, which owns the tables and is known only where the migrations run. `fellow migrate` opens
   what it creates to the role of the application: rows, and nothing else. A table that a migration closed stays closed, after a restore too.
   The application adds to the audit trail and removes nothing: old entries leave through a function of the owner, which knows how many
   days are kept.
5. **`rateLimit({ by: ['ip', 'body.email'] })`** counts each account from each address, beside a wider limit for the address.
6. **What loosens these locks waits for a person** ([ADR 0054](0054-what-waits-for-a-person.md)): the function in `session.current`, with every function of the
   application that it runs, and `permissionsOnly` are part of the access that was approved.

New projects have all of them. In an application that exists nothing changes until it asks.

## Consequences

- A session was written to on every request, and is now at most once a minute. With one server and the same table, 20 to 28 thousand requests a
  second became 43 thousand, and 31 to 35 thousand with `session.current`, which costs one query by a key.
- `session.current` runs without a tenant, as the sign-in does. With a transaction for the tenant the same test gave 5 to 6 thousand.
- A route that waits for another service should not be `atomic`: its connection and the rows it changed would wait too. FW-ROUTE-018 is answered
  there with `fellow:allow`, and the reason stays in the code.
- With two roles, a `truncate` or a table created while the application runs is refused. `fellow doctor` says which arrangement a database has.
- A row that `runAsTenant()` writes for another tenant is in a transaction of its own, so an `atomic` route does not undo it. One transaction for
  two tenants would have to change who it is halfway, and row-level security is there for that not to happen.
- Someone with the role of the application can still add a false entry to the audit trail, and `fellow audit --verify` cannot tell. It can no longer
  hide one: what was written stays, in its order.
- The audit entry takes its time from the database, inside the lock of the chain: the order of the times is the order of the chain.

## Alternatives

- **Shorter sessions.** People sign in all day, and the window is only smaller.
- **Ending the sessions when a role changes.** Each place that changes a role has to remember it, and a change made in the database is not seen.
  `endSessionsOf()` is still there for a new password.
- **Refusing keys in every `authenticated` route from now on.** Applications in production count on it.
- **An outbox for the audit.** The chain of a tenant is written one entry at a time anyway, so it would add a queue and keep the lock.
