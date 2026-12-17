# ADR 0041 — PostgreSQL before a cache server for cache, rate limits and real-time channels

**Status:** accepted. **Date:** 2026-12-17.

## Context

Jobs, events, workflows and schedules already run on PostgreSQL alone ([ADR 0010](0010-operations-durable-workflows.md)).
Two things still asked for a Redis server as soon as there was more than one process: the shared cache (which also counts rate
limits) and real-time channels. The second was a trap, not only a cost: one web process plus `fellow work`, the most
common deployment, lost every broadcast sent by a job, with no warning, because the memory transport ends at the process.

Bun's client has `LISTEN`/`NOTIFY` since 1.4 (`sql.listen`), with a dedicated connection and automatic reconnection.
PostgreSQL 19 wakes only the sessions that listen to the channel being notified.

Reading the worker for this change showed another limit: with every slot busy it slept for the whole poll interval, so
short jobs ran at about `concurrency` per second.

## Decision

1. **Channels use PostgreSQL by default** when there is a database. The publishing process delivers to its own
   subscribers directly and the others by `NOTIFY`, so a pooler that drops notifications leaves what memory offered
   before, never less. Messages over the 8000-byte limit go in numbered parts of one statement, with no table. After a
   reconnection the open streams end, because browsers reload on reconnect and messages may have been lost.
2. **`FELLOW_CACHE=postgres`** stores the cache in an unlogged table, and the Stack Advisor proposes it for several
   instances. Memory stays the default: a process cannot know whether it is alone, and one process is faster without a
   query. The store has connections of its own, because a cache call inside a transaction that waited for the same pool
   could block every request.
3. **`dispatch` signals workers** after the commit. Polling stays as the guarantee; the signal only removes the wait.
   `NOTIFY` inside the caller's transaction was refused: PostgreSQL 19 still serializes the commits
   that notify on a cluster-wide lock (`async.c`), so busy writers would wait for each other.
4. **The Redis protocol stays supported**, for applications without a database and for volumes better kept out of it,
   with no preferred server: the documentation names Redis, Valkey and KiviDB together, and the store and channel tests
   pass against Redis 7.4, Valkey 9.2 and KiviDB 1.3. The generated `docker-compose.yml` uses Valkey, whose license (BSD)
   puts no condition on the application. `FELLOW_CACHE=redis` and `REDIS_URL` keep their names: they name the protocol.

A queue library was considered (bunqueue, MIT). Embedded, it stores jobs in SQLite, outside the transaction of the data;
on PostgreSQL it runs as a server of its own. Either way Fellow would lose the transactional dispatch it has.

## Measured

One machine (20 threads), `postgres:19` and `redis:7-alpine` in containers with default settings, 10 concurrent calls, Bun 1.4.5, one run of a
prototype with the same queries:

| | PostgreSQL 19 | Redis 7 |
|---|---|---|
| Message to another process, median / p99 | 0.24 / 0.60 ms | 0.14 / 0.94 ms |
| Messages published per second | 61,000 | 137,000 |
| Cache reads per second | 84,000 | 137,000 |
| Cache writes per second | 81,000 | 143,000 |
| Rate-limit increments per second, one key / 500 keys | 50,000 / 60,000 | 170,000 / 175,000 |

Worker, before and after: 40 jobs that do nothing, 4 slots, 9.1 s and 0.11 s; wait until a dispatched job starts, median
of 10, 759 ms and 16 ms.

Not measured: a database already busy with the application's own load, long runs, and an idle listening connection that a firewall
cuts without closing it (a clean drop is tested).

## Consequences

- One connection more per listening process, and up to 4 for the cache store. `fellow docs deployment` gives the sum.
- The cache shares the fate and the CPU of the database. It is emptied by a crash, and a failover starts it empty.
- `fellow backup` leaves the contents of `fellow_cache` out.
- Poolers in transaction mode need `DATABASE_DIRECT_URL`.
