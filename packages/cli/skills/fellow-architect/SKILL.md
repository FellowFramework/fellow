---
name: fellow-architect
description: Interviews the user in plain language to choose or evolve a Fellow Framework stack before scaffolding or changing infrastructure. Don't use for routine feature code, migrations, or bug fixes (use fellow-feature, fellow-migration, or fellow-fix instead).
version: 1.0.0
fellow: ^1.0.0-alpha.0
---

# Architect a Fellow stack

Use this skill whenever a person starts a new Fellow project — especially if they are not deeply technical — or wants to add major capabilities (PostgreSQL 19, multi-tenancy, a shared cache, S3/R2, email, background jobs, `<fellow-ask>`) to an existing Fellow app.

Never guess the stack on the first turn. Let Fellow's deterministic Stack Advisor drive the options, compatibility rules and package list, while you translate the conversation into plain language.

## 1. Interview in plain language

Start by calling the Stack Advisor with whatever the user already told you:

- Before a project exists (via `https://fellow.run/mcp` or the CLI):
  - MCP: call `fellow_plan_stack` with `{ answers: { ... } }`
  - CLI: `bunx @fellowframework/cli@latest stack --json --answers '{...}'`
- Inside an existing project (to evolve its stack):
  - `bun fellow intel --json` to read the active `stack`, modules and any drift
  - `bun fellow stack --json --answers '{...}'` (or `fellow_plan_stack`) to compute an incremental `diff`

When `status === "needs-input"`:

1. Ask at most **2 to 4** questions per turn from `nextQuestions`, translated into the user's language and free of framework jargon.
2. Explain *why* a choice matters using `whyItMatters` and offer clear options with sensible defaults.
3. Feed the user's replies back into `fellow_plan_stack` / `fellow stack --json --answers '{...}'` until `status === "ready"` (or the user asks to accept defaults with `--defaults` / `useDefaults: true`).
4. If `status === "invalid"`, explain the `FW-STACK-001`, `FW-STACK-002` or `FW-STACK-003` diagnostic in plain words and ask which trade-off they prefer.

## 2. Present the blueprint honestly and confirm

Before running any mutating command, summarize the resulting `blueprint`:

- **Template & front end:** `web` (Inertia v3 web app), `saas` (multi-tenant app + `accounts`), `astro`, `api` (headless typed API with OpenAPI 3.2.1) or `module`. For `web`, `saas` and `module`, choose `--frontend vue` (Vue 3, default) or `--frontend react` (React 19.3 via `@fellowframework/react`). Both Vue 3 and React 19 support opt-in SSR with client hydration (`ssr: true` in `app.ts`).
- **Services & packages:** only what the project actually needs (PostgreSQL 19 or none, memory cache for one server or a shared one in PostgreSQL for several, a cache server (Redis, Valkey or KiviDB) only without a database or for very high volume, local or S3/R2/MinIO storage, SMTP/database/webhook notifications, jobs/workflows/schedules/SSE, `@fellowframework/ask`, optional `docker-compose.yml`).
- **AI instruction files:** confirm which assistant(s) are in use (`claude` → `CLAUDE.md`, `qwen` → `QWEN.md`, `codex` → `AGENTS.md`, `gemini` → `GEMINI.md`).
- **Honest limits:** always mention every item in `blueprint.limits` and info/warning diagnostics (`FW-STACK-004`, `FW-STACK-005`, `FW-STACK-006`, `FW-STACK-007`), such as opt-in SSR (`ssr: true`), multi-instance shared cache and S3 requirements, or Astro server endpoints needing a Bun runtime.

Ask the user to confirm (or adjust any decision) before creating or editing files.

## 3. Materialize, keep instruction files current, and verify

### Keep permanent instruction files lean and up to date

Before extending or customizing `CLAUDE.md`, `QWEN.md`, `AGENTS.md` or `GEMINI.md`:

- Keep root instruction files (`CLAUDE.md`, `QWEN.md`, `AGENTS.md`, `GEMINI.md`) lean and route domain invariants into `.agents/rules/*.md`, multi-step workflows into `.agents/skills/*/SKILL.md`, deterministic gates into `.agents/hooks.json`, and isolated verification into `.agents/agents/*.md` (`bun fellow agent:setup` / `bun fellow agent:check`).
- Prefer one canonical root instruction file and native includes when a team uses more than one assistant so rules never drift.

### For a new project

Save the confirmed blueprint and scaffold from it:

```bash
bunx @fellowframework/cli@latest stack --answers '<confirmed-json>' --defaults --write stack.json
bunx @fellowframework/cli@latest new <name> --stack stack.json
cd <name> && bun install
```

Then follow the blueprint's `commands.setup` and `commands.verify`:

- For Vue and React apps: `bun fellow types`.
- If `.env.example` lists variables: `cp .env.example .env` (and run `docker compose up -d --wait` if `docker-compose.yml` was generated).
- For non-Astro apps: `bun fellow agent:check`, `bun fellow doctor`, `bun fellow migrate` (when using PostgreSQL 19), and `bun fellow check --tests`.
- For Astro sites: `bun fellow agent:check`, `bun run build` and `bun run check`.

### For an existing project

Apply the incremental `diff` returned by `fellow stack --json`:

1. Install packages in `diff.packagesToAdd`.
2. Add variables in `diff.envToAdd` to `.env.example` and `.env`.
3. Apply `diff.appChanges` and run the suggested generators with `--dry-run` first.
4. Persist the updated blueprint: `bun fellow stack --answers '<updated-json>' --write .fellow/stack.json`.
5. Verify with `bun fellow doctor` and `bun fellow check --tests`.
