# Deployment

## Profiles

| Profile | Command | Output | Use |
|---|---|---|---|
| development | `fellow dev` | Nitro dev server + Fellow module server on Bun, state-preserving HMR ([ADR 0017](adr/0017-bun-nitro-without-vite.md)) | Local work |
| aot (default, experimental) | `fellow build` | `.output/aot/<name>` executable compiled to machine code + `.output/aot/public/` + `.output/aot/server/stack-maps.json` (errors say the files of the project) | Default delivery: lower memory and faster startup, built on the platform that runs it ([ADR 0046](adr/0046-bun-aot-default-delivery.md)) |
| production | `fellow build --profile production` | `.output/` (Nitro server — including Vue 3 / React 19 SSR renderer when `ssr: true` — plus `public/`), run with `bun .output/server/index.mjs` | Bun containers/PaaS, OpenTelemetry SDK dynamic imports, or JIT execution |
| compiled | `fellow build --profile compiled` | `.output/compiled/<name>` executable + `.output/compiled/public/` | Cross-compilation (`--target`) or hosts without Bun needing JIT |
| static | `fellow build --preset static` | `.output/public/`: one HTML file per public page (`/docs/vue` → `docs/vue.html`), plus `public/` | Documentation and landing pages on a static host; no server, no database (see `fellow docs pages`) |

`fellow build` defaults to the ahead-of-time (`aot`) profile (`bun build --compile --aot`, experimental in Bun 1.5;
[ADR 0046](adr/0046-bun-aot-default-delivery.md)). On the example application (linux-x64): 80 MB executable, startup
116 ms vs 155 ms, memory after load 60 MB vs 98 MB, and about 5% less throughput than JIT. It reads `.env` like the
other profiles (`--compile-autoload-dotenv`). It builds only for the platform it runs on, so `--target` is refused:
build it in CI or in the container image that matches production. The executable profiles compile the output Nitro has
already bundled, so the application's `tsconfig.json` (`contentMappers`, for example) does not affect that step.

The `production` profile (`fellow build --profile production`) skips executable compilation and leaves `.output/` to
run with `bun .output/server/index.mjs`. Use it when you rely on dynamic optional imports such as `startTelemetry()`
(OpenTelemetry SDK packages are loaded by computed `import()` and are not bundled into single executables) or when
you want JIT throughput on Bun.

The `compiled` profile (`fellow build --profile compiled`) builds the production output and runs `bun build --compile`
with JIT. Copy the executable and the `public/` directory next to it together; static assets are served from there. A
library imported on demand (`await import(...)`) is read when it is asked for, so it costs no memory until then.
Cross-compile with `--target bun-linux-arm64` (any Bun target). Measured on the example application with Bun 1.5.0
(linux-x64): startup 148 ms vs 155 ms, memory after load 97 MB vs 98 MB, the same throughput (≈7.7k req/s on an
authenticated tenant-scoped list) and a 155 MB executable. See `fellow docs adr/0012-compiled-profile`.

`--trim` (experimental), with either executable profile (`aot` or `compiled`), is off by default. It removes the Bun
and Node.js APIs the application never calls: 155 MB becomes 86 MB in the compiled profile and 80 MB becomes 65 MB
ahead of time, with the same answers. The executable then ignores `bunfig.toml`. Numbers and limits:
[ADR 0044](adr/0044-bun-check-default-and-aot-profile.md) and [ADR 0046](adr/0046-bun-aot-default-delivery.md).

Migrations and CLI commands are not part of `.output/aot/` or `.output/compiled/`: include `modules/` (or run `bun fellow migrate` from a migration step/container before starting new web/worker instances). Production client builds omit source maps by default (`--sourcemap none`); pass `--sourcemap external` only when uploading maps privately to an error tracker, or `--sourcemap linked` for debugging.

## Container (Dockerfile)

Use a multi-stage Bun image that compiles `.output/aot/<name>` on the target platform and carries `modules/` + `package.json` + `node_modules` (or a dedicated migrate stage) so the web executable, `bun fellow migrate` and `bun fellow work` run cleanly in the same release image. Replace `my-app` with your `package.json` `name`:

```dockerfile
FROM oven/bun:1.5-slim AS build
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile
COPY . .
RUN bun fellow types && bun fellow build

FROM oven/bun:1.5-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build /app/.output/aot ./.output/aot
COPY --from=build /app/package.json ./package.json
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/app.ts ./app.ts
COPY --from=build /app/tsconfig.json ./tsconfig.json
COPY --from=build /app/modules ./modules
COPY --from=build /app/src ./src
RUN mkdir .fellow && chown bun:bun .fellow
COPY --from=build --chown=bun:bun /app/.fellow/approvals.json* ./.fellow/
USER bun
EXPOSE 3000
CMD ["./.output/aot/my-app"]
```

`bun fellow migrate` and `bun fellow work` run from the sources, so the image needs everything your modules import:
`tsconfig.json` defines the `~` alias (without it a module that imports `~/modules/...` stops with `FW-LOAD-001: Cannot find
package '~'`), and `src/` holds what modules share. Leave out the `src` line if the application has no such directory, and
add a line for any other directory your modules import from.

`.fellow/` has what people approved. `fellow build` looks there for the [access](auth.md#access-a-person-approved) somebody approved, `fellow migrate`
before it runs a migration that destroys data, and `fellow approve` writes there before a [restore](operations.md#restoring).
A `.dockerignore` that leaves the folder out has to keep these:

```
node_modules
.output
.env*
!.env.example
.fellow/*
!.fellow/stack.json
!.fellow/approvals.json
!.fellow/access.json
```

If your application has no database, migrations or background worker, the runtime stage only needs `.output/aot/` (no Bun runtime required for the web executable). If you rely on OpenTelemetry (`startTelemetry()`), build with `bun fellow build --profile production`, copy `.output`, and use `CMD ["bun", ".output/server/index.mjs"]`.

`fellow backup` and `fellow restore` call the client tools of PostgreSQL (`pg_dump`, `pg_restore`, `psql`), which the Bun image
does not have. Add them to the runtime stage, in the major version of your server or a newer one: `pg_dump` refuses a server
newer than itself, and Debian's own package may be older than your PostgreSQL. Tools older than the ones that made a copy may
not read it.

```dockerfile
RUN apt-get update && apt-get install -y --no-install-recommends postgresql-common ca-certificates \
  && /usr/share/postgresql-common/pgdg/apt.postgresql.org.sh -y \
  && apt-get install -y --no-install-recommends postgresql-client-19 && rm -rf /var/lib/apt/lists/*
```

Run migrations once per release before switching traffic (for example `bun fellow migrate` in a pre-deploy hook or one-off container) and start `bun fellow work` as a separate container from the same image when using background jobs, workflows or schedules.

Because the same release image runs both web (`./.output/aot/my-app`) and worker (`bun fellow work`, which does not listen on port 3000), configure HTTP health checks (`/__fellow/health` and `/__fellow/ready`) on the **web** service in your orchestrator (Docker Compose, Swarm, CapRover or Kubernetes) instead of baking an HTTP `HEALTHCHECK` into the shared `Dockerfile`—otherwise worker containers will be marked `unhealthy` and restarted in a loop (if you bake a `HEALTHCHECK` into a web-only image, pass `--no-healthcheck` when running `bun fellow work`).

## A person approves the deploy

*Preview.* Say in `app.ts` how the application goes to production, with the command you use today:

```ts
import { defineApp } from '@fellowframework/core'

export default defineApp({ operations: { deploy: { run: 'bun infra/production.ts' } } })
```

```bash
bun fellow deploy           # shows what would go, asks, and runs the command
bun fellow deploy --check   # only says whether this commit is approved: exit 0 or 1
```

What goes is a commit. `fellow deploy` refuses when there are files outside it (FW-DEPLOY-001), an error of `fellow check`, or access or a
destructive migration nobody approved. Whoever approves reads the commits and the migrations that came after the last one.
The approval is for every file of the commit and for the command: running it again asks nothing, and a new commit asks
again. Committing `.fellow/approvals.json` does not change what was approved. The command finds the commit in `FELLOW_DEPLOY_COMMIT`.

An agent cannot answer the question. A person runs `fellow deploy`, or `fellow approve deploy.production` for the agent to run it afterwards.
Two more places hold the same rule:

- **The script itself.** With `bun fellow deploy --check || exit 1` in its first line, it stops whoever calls it directly.
- **CI.** A job that deploys runs `bun fellow deploy --check` before. The approval goes in the repository with the code.

`operations.deploy.run` may be any command: `bunx wrangler deploy`, `git push production main`, a script that calls an API. Before running
that command, or the ones of common tools (`docker push`, `kubectl apply`, `vercel --prod`), the hook of an agent asks the person
(`fellow docs agents`).

## Processes

| Process | Command | Scale |
|---|---|---|
| web | `./.output/aot/<name>` (default) or `bun .output/server/index.mjs` (`--profile production`) | horizontally, behind a load balancer |
| worker | `fellow work` | one or more; required when the app uses jobs, durable events, workflows or schedules |

Deploy both from the same release. On `SIGTERM` the worker finishes running jobs; the web process
finishes the requests it has (below).

## Shutdown

On `SIGTERM` or `SIGINT` the web process:

1. stops accepting connections;
2. ends open event streams (`/__fellow/events`), which browsers reopen on another instance by themselves;
3. waits for the requests in progress, up to `SERVER_SHUTDOWN_TIMEOUT` seconds (default 5), then cuts the ones left;
4. closes the database, cache and broadcast connections and exits.

Give the orchestrator's grace period a few seconds more than `SERVER_SHUTDOWN_TIMEOUT` (Docker waits 10 s by default,
Kubernetes 30 s). New connections are refused from step 1 on, so a load balancer that still lists the instance gets
errors: remove it from the balancer first, or delay the signal (in Kubernetes, a `preStop` sleep of a few seconds).
See [ADR 0039](adr/0039-tenant-scoped-idempotency-and-server-lifecycle.md).

## Slow requests

Bun closes a connection that sends no byte for 10 seconds, and the client gets no response at all (`curl` exits with
52, a proxy answers 502). When a route takes longer than that to answer, raise the limit in `app.ts`:

```ts
export default defineApp({ server: { idleTimeout: 60 } })   // seconds: 10 to 255, or 0 for no limit
```

It applies to every request of the web process, and `fellow dev` cuts at the same point (restart it after changing the
value; one that is not a plain number means no limit there). A proxy in front has its own limit (nginx's default
is 60 s). Work that takes longer than a person waits belongs in a job. Bun's PostgreSQL pool has no limit on how long a
query waits for a free connection: with every connection busy, requests queue until this timeout.

## Connections

Each process opens its pool (`FELLOW_DB_POOL_MAX`, default 10), one connection to listen for notifications (a worker
always; a web process once a browser subscribes to a channel) and, with `FELLOW_CACHE=postgres`, up to 4 for the cache.
What a transaction writes apart from itself, such as `audit()`, uses up to 4 more, closed after 30 seconds without use.
Keep the sum over all processes below PostgreSQL's `max_connections` (default 100).

## Two roles

*Preview.* Row-level security does not protect a table from the role that owns it: the owner can switch the policy off,
drop the trigger that keeps the audit trail as it was written, or drop the table. With a single role, so can whoever
finds a way to run SQL in the application. Give the tables to a second role, which only `fellow migrate` and
`fellow restore` use:

```sql
-- As a superuser, once.
create role app_owner login password '…' nosuperuser nocreatedb nocreaterole nobypassrls;
create role app login password '…' nosuperuser nocreatedb nocreaterole nobypassrls;
create database app owner app_owner;
```

```bash
DATABASE_URL=postgres://app:…@db:5432/app                       # the web process, `fellow work`, the tests
FELLOW_MIGRATE_DATABASE_URL=postgres://app_owner:…@db:5432/app  # only where `fellow migrate` runs
```

`fellow migrate` opens each table and sequence it creates, in any schema of yours, to the role of `DATABASE_URL`: it reads and
writes rows, and cannot change what protects them. Three things it cannot do even so:

- **What a migration closed** with `revoke` stays closed, also after `fellow restore`.
- **The audit trail** only grows. Old entries leave through a function of the owner, which keeps as many days as
  `FELLOW_AUDIT_RETENTION_DAYS` said at the last `fellow migrate`, or all of them when it said nothing: give the variable to that step too.
- **The list of applied migrations** is for it to read.

`fellow doctor` says which of the two arrangements a database has, which tables are closed, and whether the application can still
create something, which would be its own. Without the second variable everything works as before, with one role.

New projects have both roles in `.env.example`, in the files of Docker and in the CI, whose tests run without the owner; name
`FELLOW_MIGRATE_DATABASE_URL` in the `.env.example` of yours and `fellow make:ci` does the same.

A database that is already in use changes owner once, with the application stopped, and in each database of the role:

```sql
-- As a superuser, connected to the database of the application.
create role app_owner login password '…' nosuperuser nocreatedb nocreaterole nobypassrls;
reassign owned by app to app_owner;
alter database app owner to app_owner; -- who owns the database creates in the schema `public`
revoke create on schema public from app, public;
revoke create on database app from app, public;
grant usage on schema public to app;
grant select, insert, update, delete, maintain on all tables in schema public to app;
grant usage, select, update on all sequences in schema public to app;
```

Then `fellow migrate`, with both variables, and `fellow doctor`. A `truncate`, or a table created while the application
runs, is refused from then on: use `delete`, and a migration.

## Caching

The client build writes every script, stylesheet and font under `public/_fellow/` with a content hash in its name,
and the server sends them with `Cache-Control: public, max-age=31536000, immutable`: a returning visitor reuses them
without asking the server, and a CDN in front can keep them. A missing `/_fellow/` file is `404` with `no-store`.
Other files in `public/` (such as `favicon.svg` or a logo) keep their name when they change, so they go out with
`Cache-Control: no-cache`: browsers and CDNs keep a copy but ask before using it, and an unchanged file costs a `304`. Beside each script and style the build writes the same in br, gzip and zstd, and the server sends the one the browser takes: a proxy in front has nothing to compress.
Pages get no long-lived cache header, so a deploy shows at once.

## Environment

| Variable | Required | Meaning |
|---|---|---|
| `DATABASE_URL` | yes | PostgreSQL with a role **without** `BYPASSRLS` (checked by `fellow doctor`) |
| `FELLOW_MIGRATE_DATABASE_URL` | recommended (*Preview*) | The same database, with the role that owns the tables. Set it only where `fellow migrate` and `fellow restore` run ("Two roles") |
| `FELLOW_SECRET` | yes | Signs bearer access tokens (HS256); at least 32 random bytes (sessions are random opaque IDs stored hashed in PostgreSQL) |
| `NODE_ENV=production` | yes, in every process | Disables development tokens and verbose errors, and keeps undelivered messages out of the log. The ahead-of-time executable assumes it; `fellow work` runs from source and does not |
| `DATABASE_DIRECT_URL` | behind a pooler in transaction mode | PostgreSQL without the pooler, to the same database as `DATABASE_URL`. Used to listen for notifications (real-time channels between processes, immediate start of jobs), to hold the lock of `fellow backup --due` and to restore |
| `REDIS_URL` | with Redis, Valkey or KiviDB | Used by `FELLOW_CACHE=redis` and `FELLOW_BROADCAST=redis` |
| `SERVER_SHUTDOWN_TIMEOUT` | no | Seconds the web process waits for open requests on shutdown (default 5) |
| `FELLOW_CACHE=postgres` | several web instances | Cache, rate limits and single sign-on attempts shared through your database (the default, `memory`, is per process: a login that starts in one and returns to another fails). `redis` uses a server that speaks that protocol (Redis, Valkey, KiviDB) instead |
| `FELLOW_BROADCAST` | optional | Real-time channels across instances and workers: `postgres` (default with `DATABASE_URL`), `redis` (Redis, Valkey, KiviDB) or `memory` |
| `FELLOW_STORAGE=s3` | several instances | Object storage instead of `FELLOW_STORAGE_PATH` on local disk. With the local disk, `storage.temporaryUrl` links are served by the instance that has the file, so several web instances need S3 or one shared volume |
| `FELLOW_TRUST_PROXY` | behind a proxy | Number of reverse proxies in front of the server (`true` is one; `2` for a CDN in front of nginx). The client IP (rate limits, audit) is read from the right of `X-Forwarded-For`. Set it to the proxies **every** request passes through: a larger number lets clients that reach the server around a proxy choose their IP |
| `FELLOW_LOG_LEVEL` | optional | `debug`, `info` (default), `warn`, `error` |
| `FELLOW_ZOD_COMPILE=0` | optional | Use Zod's runtime parser instead of the compiled fast path (diagnosis only; results are the same) |
| `FELLOW_SLOW_QUERY_MS` | optional | Slow query threshold (default 500) |
| `FELLOW_OPERATIONS_RETENTION_DAYS`, `FELLOW_AUDIT_RETENTION_DAYS` | optional | Retention of operations rows (default 30 days) and audit entries (off unless set), applied daily by `fellow work`. With two database roles, set the second where `fellow migrate` runs too |
| `FELLOW_BACKUP_DATABASE_URL` | for backups | Separate `BYPASSRLS` role used only by `fellow backup`. Set it where that runs, never in the web process or in `fellow work` |
| `OTEL_SERVICE_NAME`, `OTEL_EXPORTER_OTLP_ENDPOINT` | optional | OpenTelemetry export (see `fellow docs operations`) |

## Checklist

1. `fellow migrate`, `fellow check --tests` and `fellow build` in CI, with PostgreSQL 19 as a service: with the migrations
   applied, the check also compares the code with the database (`fellow docs diagnostics`). `fellow upgrade:check` when the
   framework changes.
2. `fellow doctor` against the production database once (RLS role, owner of the tables, migrations, isolation).
3. `fellow migrate` before rolling out; destructive migrations need `fellow approve`. Fellow automatically retries
   PostgreSQL `0A000` (`cached plan must not change result type`) if a running instance holds a cached `SELECT *` plan
   during a live `ADD COLUMN` migration, though listing explicit columns in queries remains best practice for zero-downtime rollouts.
   Read its warnings: FW-JOB-002 and FW-JOB-003 are jobs and workflows that wait in this database and that the new release
   does not understand (`fellow docs operations`).
4. HSTS and a Content-Security-Policy (`fellow docs routes`, "HSTS and Content-Security-Policy"): Fellow does not send them by default.
5. Health checks: liveness `/__fellow/health`, readiness `/__fellow/ready`, and (if enabled via `opsDashboard: true`) the auth-protected Web Operations Dashboard at `/__fellow/ops` and `/__fellow/ops.json`.
6. At least one `fellow work` process; `fellow queue:status` shows live workers.
7. `operations` in `app.ts`, the server's cron calling `fellow backup --due`, and a monitor outside the machine on
   `/__fellow/ready` (`fellow docs operations`, "Operations in app.ts"). `fellow ops:sheet` writes down what is running.
8. Retention runs daily in `fellow work` (from 03:00 UTC; `retention` in `app.ts`); check `fellow schedule:list` shows `fellow.retention`, or set `retention: false` and schedule `fellow retention:run` yourself.
