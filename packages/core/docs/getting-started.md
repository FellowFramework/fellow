# Getting started

## Supported versions

- **Runtime:** Bun `>= 1.4.4` (no Node.js, no Vite)
- **Database:** PostgreSQL `19` (recommended and CI-tested default — `pgvector/pgvector:pg19` with `pgvector` 0.8+, or `postgres:19-alpine`; earlier PostgreSQL `14+` releases with `FORCE ROW LEVEL SECURITY` also work) with a `NOSUPERUSER NOBYPASSRLS` application role
- **Server & front ends:** Nitro `3` (`3.0.261103-rc`), Vue `3` or React `19.3` over Inertia `v3` (with opt-in SSR hydration), Astro `7+` (`@fellowframework/astro`), Zod `4` (or any Standard Schema)

Unsure which template, database or services fit your project? Start with the Stack Advisor (interactive in a terminal, or `--json` for coding agents):

```bash
bunx @fellowframework/cli stack --write stack.json
bunx @fellowframework/cli new records --stack stack.json
```

Or scaffold directly from a template:

```bash
bunx @fellowframework/cli new records                    # web template (default)
cd records && bun install && cp .env.example .env
fellow migrate && fellow dev
```

## Templates

| Template | For | Contents |
|---|---|---|
| `web` | Vue 3 applications | `app.ts`, `index.html` shell, a `home` module with a page, lean AI instruction file(s), tests |
| `saas` | Multi-tenant Vue 3 products | `web` plus the `accounts` module (users, memberships, sign-in/out, login page) and `moduleActivation: true` |
| `astro` | Content & documentation sites | Astro integrated with `@fellowframework/astro` (`virtual:fellow`, docs collection, `/llms.txt`, optional `<fellow-ask>`) |
| `react` | React 19.3 applications | React 19.3 over Inertia v3 (`@fellowframework/react`), `.tsx` pages (`definePage`), typed client/hooks, opt-in SSR hydration, `Bun.build` + Nitro 3 (no Vite) |
| `api` | Headless typed APIs (mobile, services, separate front ends) | Nitro + Bun without Vue or `index.html`: typed routes, OpenAPI 3.1, browser-safe contracts, tests |
| `module` | Module authors | `web` plus `modules/<id>` with a README, and `fellow.json` pointing at a local registry (`./registry`) |

```bash
fellow new municipal --template saas
fellow new portal --template astro
fellow new studio --template react --assistants claude,codex
fellow new ledger-api --template api --assistants qwen
fellow new billing --template module --module billing
```

`fellow new` generates lean, stack-tailored permanent instruction files matching the active AI coding assistant (`CLAUDE.md` for Claude Code, `QWEN.md` for Qwen Code, `AGENTS.md` for OpenAI Codex, `GEMINI.md` for Gemini CLI / Antigravity) — auto-detected from the environment or chosen explicitly with `--assistants claude,codex,qwen,gemini|all|none` — alongside the full layered `.agents/` architecture (scoped `.agents/rules/`, official `.agents/skills/`, isolated `.agents/agents/` subagents, and deterministic `.agents/hooks.json`).

When `--stack` is passed, `fellow new` writes `.fellow/stack.json`, `docs/adr/0001-stack.md`, tailored `app.ts` and `.env.example`, and an RLS-safe, localhost-bound `docker-compose.yml` (`pgvector/pgvector:pg19` mounted at `/var/lib/postgresql` with `vector` installed as superuser and a non-superuser app role, plus optional Redis and MinIO).

Every server template passes `fellow check` as generated (and Vue/React templates ship with `src/fellow.gen.ts`). Next steps:

1. Verify the generated `.agents/` rules, skills, subagents and hooks with `fellow agent:check` (or run `fellow skills:install --target .claude/skills` if you also want Claude-specific skill copies). The generated `.mcp.json`
   already points MCP clients at `fellow mcp`.
2. `fellow make:resource <module>.<entity> --fields ...` for the first feature, then `fellow check --tests`.
3. `fellow tenant:create <slug> --name ...` and `fellow token --tenant <uuid> --permission <p>` to call the API.

Read next: `fellow docs modules`, `fellow docs routes`, `fellow docs pages`, `fellow docs vue`, `fellow docs astro`, `fellow docs react`, `fellow docs tenancy`, and
`fellow docs publishing` for module authors. `fellow docs deployment` covers production.
