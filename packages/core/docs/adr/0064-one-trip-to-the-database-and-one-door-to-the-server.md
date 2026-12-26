# ADR 0064: One trip to the database, and one door to the server

- Status: accepted (*Preview*)
- Date: 2026-12-26
- Completes: [ADR 0017](0017-bun-nitro-without-vite.md) (Nitro under Fellow), [ADR 0016](0016-keep-bun-sql.md) (`Bun.SQL`)

## Context

Nitro 3 and Bun 1.5 were read for what Fellow did not use yet, and what was found was tried on the reference application:

1. **A query of a tenant crossed the network four times:** `begin`, the tenant, the query, `commit`, each waiting for the one before. With the database on another machine that is most of the time of a request.
2. **A `server.ts` in the folder of the project answered every URL without a route,** and a `nitro.config.ts` added routes. Neither had sign-in, tenant, limits or audit, and `fellow check` said "No problems found".
3. **What a signed-in person received had no `Cache-Control`,** so a cache on the way could decide for itself.
4. **`HEAD` reached the handlers of `GET`,** and Nitro left the body out without telling whoever was writing it. An event stream went on, with its subscriptions and timers, for a client that was already answered.
5. **Scripts and styles went out as they are,** unless a proxy compressed them, again for each visitor.
6. **`cache.remember()` computed the same value once for each request that missed it at the same time.**

## Decision

1. **The four commands of a query leave together** and the answers come together. PostgreSQL runs them in order. When one fails it refuses the ones after it and `commit` rolls back, so a query never runs without the tenant that came before it. `transaction()` stays as it was: what comes next there depends on what came before.
2. **Nitro does not look for a server entry,** and FW-ARCH-006 (warning) points out that file and any configuration of Nitro. A change in one of them is a change of access, which a person approves.
3. **`Cache-Control: private, no-cache`** goes out with what is not public, with what a public route answers to somebody signed in and with what sets a cookie, when the route says nothing.
4. **`HEAD` ends the body** that the handler began.
5. **The build writes each script and style in br, gzip and zstd too,** and the server sends the one that the browser takes.
6. **Of the requests of one process that miss the same key at once, one computes.** Not inside a transaction, where who waits holds a connection. When it fails, each of the others asks by itself.

## Consequences

- With one millisecond of delay each way added between the application and the database, a query went from 9.7 to 2.5 ms, and 40 at once from 1,040 to 4,140 per second. With both on one machine, a listing with login and row-level security went from 5,740 to 8,416 requests per second, and its p99 from 8.7 to 6.7 ms (`benchmarks/profiles`, ahead-of-time executable, six rounds of each version in turn).
- A statement that PostgreSQL only refuses in `commit` (a deferred constraint) still fails the query, with its own error.
- `private, no-cache` lets the browser keep a page for the back button, and asks before using it again. Where not even that may stay, the route says `no-store`.
- Tried against a real server: every connection busy and the time limit reached, a connection ended by the server in the middle, a cancel that arrives late, an error in each of the four commands, and 2,000 queries of two tenants with errors among them. **Not tried: a pooler in transaction mode** (PgBouncer), which supports commands sent together but was not at hand.

## What Nitro 3 has and Fellow does not use

- **`defineCachedHandler`, and `cache` or `swr` in a route rule.** On a hit the handler does not run, and neither do permission, tenant and audit.
- **Tasks.** Two runs of one task at the same time become one, with the payload of the first. The queue and the schedules of Fellow keep each one, and survive a restart.
- **`nitro serve` without a build.** It is experimental, and what goes to production is compiled ahead of time.
- **Its storage and its database layer.** They know nothing of the tenant.
