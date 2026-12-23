# ADR 0048: Each test process has its own job queues, on a shared database

**Status:** accepted. **Date:** 2026-12-23.

## Context

`fellow check --tests --parallel` runs one process per CPU core on one database. They took each other's jobs, and opened
more connections than PostgreSQL allows by default (100). In an application with 92 passing tests, on 20 cores, 29 failed
and the report blamed the code.

## Decision

1. **`createTestApp()` stores its queues under a prefix of the process** (`test:<pid>:<random>:`), claims only those, and
   deletes what is left in `close()`. `sharedQueues: true` turns this off, for a test that dispatches to a separate
   `fellow work`.
2. **`--parallel` divides the free connections** among the processes (`FELLOW_DB_POOL_MAX`) and starts fewer of them when
   each would have less than 4.
3. **A run that exhausts the connections is `infrastructure` (`FW-ENV-005`)**, whatever else failed in it.

## Alternatives refused

- **One database per test process.** It would also separate rows, but needs `CREATE DATABASE`, which the application's
  role should not have, and repeats every migration per process. It remains open as an option.
- **Clear the queue before each test.** It deletes the jobs of the process next door.

## Honest limits

Only queues and connections are separate. Rows are still shared: tests that run in parallel keep using tenants and
values of their own, and one that counts every row of a table can still see its neighbor's.

## Conditions for reassessment

Tests of real applications failing in parallel because of shared rows.
