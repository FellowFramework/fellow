# ADR 0039 — Tenant-scoped idempotency keys and the web server's lifecycle

**Status:** accepted. **Date:** 2026-12-17.

## Context

1. `fellow_jobs` and `fellow_workflows` had a unique index on `(name, idempotency_key)`. Two tenants using the same key
   collided: the second job was dropped, and the second `startWorkflow` returned the first tenant's instance id. Row-level
   security does not cover these tables (workers read them across tenants), so nothing else caught it.
2. On `SIGTERM`, an open event stream held the process for the whole grace period and was cut by force. The pools were
   never closed, and nothing called `setDraining()`.
3. Bun closes a connection that sends no byte for 10 s, and an application had no way to change that: a slower route
   ended with no response.

## Decision

**The tenant goes in the stored key**, `<tenant id>:<key>`, instead of in the index. It needs no migration, and
instances of the previous version keep working during a rollout (an index change would break their `on conflict`). A key
stored by an earlier version is looked up as it was, within its own tenant, so an upgrade does not repeat a job. The
framework's own keys (event deliveries, schedules, retention) were unique already and stay as they are.

**The server's lifecycle uses Nitro's hooks, not a server entry.** `shutdown` ends the event streams and marks the
instance as draining; `close` closes the database, cache and broadcast connections. `server.idleTimeout` is applied per
request with Bun's `server.timeout()`, from the `request` hook. Nitro's documented place for server options, the server
entry, also registers a catch-all `/**` route: a `POST` to a `GET` route would match it and answer 404 instead of 405.
The shutdown deadline stays in `SERVER_SHUTDOWN_TIMEOUT`, which Nitro reads before the application loads.

## Consequences

- SQL that reads `idempotency_key` sees the tenant prefix. While both versions run, the old one does not recognise keys
  stored by the new one.
- The server stops listening as soon as the signal arrives, so readiness never shows "draining" to a new connection. The
  orchestrator must take the instance out of rotation first; `fellow docs deployment` says so.
- `fellow dev` reads the literal `idleTimeout` from `app.ts` for the server in front of the application, so a slow
  request fails in development when it would in production.
- Bun's PostgreSQL pool has no limit on the wait for a free connection. With an unresponsive database a request still
  ends without a response at the idle limit; Fellow does not answer 503 there yet.
