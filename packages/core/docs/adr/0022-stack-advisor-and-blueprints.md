# ADR 0022 — Stack Advisor and blueprints

**Status:** accepted; amended by [ADR 0035](0035-separate-templates-from-frontend.md) (templates separated from `--frontend vue|react`).

## Context

Fellow covers several distinct shapes of software: static Astro documentation and marketing sites with zero database, Vue 3 web applications, multi-tenant SaaS products with PostgreSQL row-level security, React 19.3 SPAs over a Fellow API, headless APIs, and publishable modules. Each shape combines optional capabilities (PostgreSQL 19 vs none, memory vs Redis cache, local disk vs S3/R2/MinIO storage, SMTP/database/webhook notifications, transactional jobs/workflows/schedules/SSE, `@fellowframework/ask`, OpenTelemetry and local Docker services).

When a builder — especially a non-technical founder or domain expert — starts a project with an AI coding agent (Claude Code, OpenAI Codex, Qwen Code, Gemini CLI / Antigravity), the agent otherwise has to guess packages, templates and environment setup on the first turn. Guessing leads to unnecessary dependencies (installing Vue or PostgreSQL for a static site or stateless API), incompatible deploy targets (Cloudflare static with server routes), bloated legacy instruction files, or broken local RLS setups (Docker Postgres defaulting to a superuser role).

At the same time, Fellow never calls an LLM or assumes an AI provider.

## Decision

1. **Pure deterministic Stack Advisor in `@fellowframework/core/stack`.**
   - Exports `stackQuestions`, `resolveStackAnswers`, `parseStackAnswers`, `planStack`, `renderStackAdr` and `renderInstructionFiles` with zero `node:` or `bun:` imports so the same engine runs in the Bun CLI, `fellow mcp`, Cloudflare Workers (`https://fellow.run/mcp`) and browser WebMCP.
   - Prunes irrelevant branches automatically (e.g., skipping PostgreSQL RLS, Redis and background workers for a static site).
   - Validates combinations with stable diagnostics `FW-STACK-001` through `FW-STACK-007` and records honest limits (such as no `@fellowframework/react` Inertia page adapter and no Vue SSR with hydration yet).
   - Uses PostgreSQL 19 as the default database requirement (from `FELLOW_MANIFEST.requirements.postgresql`).
   - Produces a versioned `StackBlueprint` persisted at `.fellow/stack.json` plus `docs/adr/0001-stack.md`, and computes an incremental `StackEvolutionDiff` when given an existing project's `current` blueprint.

2. **One conversation, three surfaces:**
   - **Before a project exists:** `fellow_plan_stack` on `https://fellow.run/mcp` (and WebMCP) and `bunx @fellowframework/cli stack [--json]`.
   - **Inside a project:** `bun fellow stack [--json]` and `fellow_plan_stack` on `bun fellow mcp` automatically detect the current stack (`.fellow/stack.json` reconciled with files on disk) and return an evolution diff. `fellow intel --json` includes the detected `stack` and any drift.
   - **Terminal users:** running `fellow stack` in an interactive TTY without `--json` conducts the same interview step by step.

3. **Real materialization across every recommended stack:**
   - `@fellowframework/build` skips client bundling and the HMR module server when `index.html` is absent (enabling headless `api` builds without Vue) and compiles `.tsx` with `Bun.build` for the `react` template without Vite.
   - `generateClientTypes` emits pure zero-Vue `routes` and `Routes` in `src/fellow.gen.ts` for non-Vue front ends (such as `react`), while keeping the full `@fellowframework/vue` `api` and `pages` exports for Vue projects.
   - `fellow new` provides `web`, `saas`, `astro`, `react`, `api` and `module` templates, accepts `--stack <file-or-json>` and `--assistants <claude,codex,qwen,gemini|all|none>`, and generates an RLS-safe `docker-compose.yml` (`postgres:19-alpine` with a `NOSUPERUSER NOBYPASSRLS` role, plus optional Redis and MinIO) when local services are chosen.
   - `fellow doctor` respects no-database / public stacks (exit 0 without `DATABASE_URL` or `FELLOW_SECRET` when neither is needed) and warns when stack-declared Redis or S3 variables are missing.

4. **Lean, assistant-aware permanent instruction files (`CLAUDE.md`, `QWEN.md`, `AGENTS.md`, `GEMINI.md`):**
   - `fellow new` and `fellow stack` tailor permanent instruction files to both the chosen stack and the active coding assistant (auto-detected from the environment or chosen via `--assistants`).
   - Following modern context-engineering rules (such as Claude 5+ context engineering), generated files stay concise (under ~30 lines), rely on progressive disclosure (`fellow intel --json`, `fellow context --pack --json`, `fellow docs`, `fellow mcp`), omit rules already enforced mechanically by `fellow check`, and use `@<primary>` imports when multiple tools share a repo so instructions never drift.
   - The official `fellow-architect` skill instructs agents to verify current context-engineering guidance for their active assistant before customizing project instruction files.

## Consequences

- Non-technical builders can describe what they want to build in everyday words and arrive at a validated, testable, minimal Fellow stack for Vue 3, Astro, React 19.3, or headless APIs without manually wiring templates, Docker RLS roles or `.env.example`.
- Stack rules live in one pure TypeScript module in `@fellowframework/core`, preventing drift between the website MCP server, the CLI and project intelligence.
- Root AI instruction files stay small, accurate to the actual stack, and aligned with each coding assistant's native conventions.
