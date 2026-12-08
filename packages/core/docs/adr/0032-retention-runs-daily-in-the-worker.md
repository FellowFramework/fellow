# ADR 0032 — Retention runs daily in the worker

**Status:** accepted.

## Context

- Modules declare retention in their manifest (`retention: [{ table, days }]`), but nothing applied it unless an
  operator scheduled `fellow retention:run` outside Fellow. One application ended up with a daily loop in its
  container start script. A policy that only runs when someone remembers to schedule it is a promise the
  application does not keep, and retention is often a legal duty.
- Nothing pruned expired sessions either, although the `pruneSessions` comment said the scheduler did.

## Decision

- `fellow work` queues one `fellow.retention` job a day, from a UTC hour (default 3). The idempotency key is the UTC
  date rather than a cron minute, so any number of workers, and `fellow work --once` run hourly by an outside cron,
  queue it exactly once and never skip a day.
- The job runs `applyRetention` over the manifests registered at boot (`getApp().modules`), so it needs no project
  files at runtime: module policies per tenant in its context, the audit log when `FELLOW_AUDIT_RETENTION_DAYS` is
  set, finished operations records (`FELLOW_OPERATIONS_RETENTION_DAYS`, default 30), expired idempotency keys and
  expired sessions. `fellow retention:run` shares the same code.
- It is on by default. `retention: { hour }` in `app.ts` moves it; `retention: false` turns it off for deployments
  that keep their own schedule. `--no-scheduler` workers skip it, like cron schedules.
- `fellow schedule:list` and the operations dashboard list it as `fellow.retention`.

## Consequences

- What a module declares happens without extra infrastructure.
- Upgrading an application whose modules declared retention but never ran it deletes the expired rows on the first
  day after the upgrade. The upgrade notes say so first, and `fellow retention:run --dry-run` shows the count
  beforehand.
- The job runs on the `default` queue: a deployment whose workers serve only other queues queues it but never runs
  it, like any job there.
