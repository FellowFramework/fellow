# Getting started

Fellow is a full-stack TypeScript framework on **Bun 1.5**, **Nitro 3**, **TypeScript 7.1**, and **PostgreSQL 19** built so **people and AI coding agents work safely in the same codebase**. Out of the box you get modular routes and pages (Vue 3, React 19, Astro, or headless API), sessions/CSRF, multi-tenant row-level security, queues, durable workflows, a live ops dashboard, OpenAPI, MCP, and an audited AI SDK (`@fellowframework/core/ai`) — with one explicit way to write each thing and deterministic verification on every change.

## Your first 2 minutes

You need Bun and, for the templates with a database, Docker or a PostgreSQL 19 of your own. These commands run as they are, one after
the other, up to a person who signs in:

```bash
bunx @fellowframework/cli@latest new my-app --template saas
cd my-app
bun install
cp .env.example .env
docker compose up -d --wait                  # PostgreSQL 19 on this computer
bun fellow doctor                            # says what is missing
bun fellow migrate                           # creates the tables
bun fellow tenant:create acme --name "Acme"  # the first tenant
bun modules/accounts/seed.ts you@example.com acme accounts.operator   # who signs in: shows the password once
bun fellow dev                               # http://localhost:3000
```

Sign in at `/login`. The role `accounts.operator` also opens the operations dashboard, at `/__fellow/ops`. `fellow new` ends with the list of its
template, and the README of the new application has it too: without a database there is no `docker compose`, no `migrate` and no first person.

- **`@latest` makes Bun ask npm which version is the newest.** Without it, `bunx` may run the copy of the day before, which makes an application of that version.
- **The port 5432 is taken.** Set `POSTGRES_PORT` in `.env`, and the same port in the two addresses below it.
- **A PostgreSQL of your own.** Create the database, run `docker/postgres-init.sql` in it as a superuser, and set the two addresses in `.env`. The
  application enters with a role that is not a superuser, or PostgreSQL would not separate the tenants.
- **`FELLOW_SECRET` can stay empty on this computer.** `fellow dev` makes one, in `.fellow/local/dev-secret`, which git ignores. In production
  (`NODE_ENV=production`) that file is not read: the server needs its own secret ([ADR 0059](adr/0059-the-first-run-asks-for-nothing.md)).

`fellow dev` answers only this computer. To open it on a phone or on another computer, start it with `--host 0.0.0.0` and
type, on that device, the code shown in the terminal. `--allow` lists what needs no code: a name of your hosts file, an
address or a range (`fellow dev --host 0.0.0.0 --allow app.test,192.168.1.0/24`). Whoever comes through a proxy or a
tunnel types the code too. To let in everyone who reaches a proxy that runs on this computer, list its public name and
its address: `--allow dev.example.com,127.0.0.1`.

Unsure which template, database or services fit your project? Run the Stack Advisor (interactive in a terminal, or `--json` for coding agents):

```bash
bunx @fellowframework/cli@latest stack --write stack.json
bunx @fellowframework/cli@latest new records --stack stack.json
```

## Supported versions

- **Runtime:** Bun `>= 1.5` (no Node.js, no Vite)
- **Database:** PostgreSQL `19` (recommended and CI-tested default — `pgvector/pgvector:pg19` with `pgvector` 0.8+, or `postgres:19-alpine`; earlier PostgreSQL `14+` releases with `FORCE ROW LEVEL SECURITY` also work) with a `NOSUPERUSER NOBYPASSRLS` application role
- **Server & front ends:** Nitro `3` (`3.0.26122300`), Vue `3` or React `19.3` over Inertia `v3` (with opt-in SSR hydration), Astro `7+` (`@fellowframework/astro`), Zod `4` (or any Standard Schema)

## Templates

`--template` picks the application shape, and `--frontend vue|react` picks the Inertia front end (default `vue`) for `web`, `saas` and `module` ([ADR 0035](adr/0035-separate-templates-from-frontend.md)). `--template vue` and `--template react` also work as shorthands for `--template web --frontend vue|react`.

| Template | For | Contents |
|---|---|---|
| `web` | Web applications (Vue 3 or React 19) | `app.ts`, `index.html` shell, a `home` module with a page, lean AI instruction file(s), tests |
| `saas` | Multi-tenant products (Vue 3 or React 19) | `web` plus the `accounts` module (users, memberships, sign-in/out, login page) and `moduleActivation: true` |
| `astro` | Content & documentation sites | Astro integrated with `@fellowframework/astro` (`virtual:fellow`, docs collection, `/llms.txt`, optional `<fellow-ask>`) |
| `api` | Headless typed APIs (mobile, services, separate front ends) | Nitro + Bun without a front end or `index.html`: PostgreSQL, API keys for each tenant, rate limits, typed routes, OpenAPI 3.2.1, browser-safe contracts, tests |
| `module` | Module authors (Vue 3 or React 19 host) | `web` plus `modules/<id>` with a README, and `fellow.json` pointing at a local registry (`./registry`) |

```bash
fellow new my-app --frontend vue
fellow new studio --frontend react --assistants claude,codex
fellow new municipal --template saas --frontend react
fellow new portal --template astro
fellow new ledger-api --template api --assistants qwen
fellow new billing --template module --module billing
```

The template `api` ends its first steps with a key and a request to try it: `GET /api/whoami` says whose key it is. Each key enters only the
routes that name a permission it has, and has 120 requests a minute in each one: both are lines of `app.ts` (`fellow docs auth`, "Service API keys").
An API without a database is a stack: `fellow new gateway --stack '{"kind":"api","database":"none"}'`.

`fellow new` generates lean, stack-tailored permanent instruction files matching the active AI coding assistant (`CLAUDE.md` for Claude Code, `QWEN.md` for Qwen Code, `AGENTS.md` for OpenAI Codex, `GEMINI.md` for Gemini CLI / Antigravity) — auto-detected from the environment or chosen explicitly with `--assistants claude,codex,qwen,gemini|all|none` — alongside the full layered `.agents/` architecture (scoped `.agents/rules/`, official `.agents/skills/`, isolated `.agents/agents/` subagents, and deterministic `.agents/hooks.json`).

Every template with a database comes with a `docker-compose.yml` that answers only this computer: `pgvector/pgvector:pg19`, with `vector` installed and two roles that are not superusers, one that owns the tables and one for the application. When `--stack` is passed, `fellow new` also writes `.fellow/stack.json` and `docs/adr/0001-stack.md`, tailors `app.ts` and `.env.example`, and adds to the compose file the cache server and MinIO that the stack asks for.

Every server template passes `bun run check` as generated, which is `fellow check --strict --tests`, and comes with the workflow of GitHub Actions that runs it (`fellow docs testing`). Vue/React templates ship with `src/fellow.gen.ts`. Next steps:

1. Verify the generated `.agents/` rules, skills, subagents and hooks with `fellow agent:check` (or run `fellow skills:install --target .claude/skills` if you also want Claude-specific skill copies). The generated `.mcp.json`
   already points MCP clients at `fellow mcp`.
2. `fellow make:resource <module>.<entity> --fields ...` for the first feature (it creates the module too, and brings the types of the client up to date),
   then `fellow migrate` and `fellow check --tests`.
3. `fellow token --tenant <uuid> --permission <p>` to call the API without signing in.

Read next: `fellow docs modules`, `fellow docs routes`, `fellow docs pages`, `fellow docs vue`, `fellow docs astro`, `fellow docs react`, `fellow docs tenancy`, and
`fellow docs publishing` for module authors. `fellow docs deployment` covers production.
