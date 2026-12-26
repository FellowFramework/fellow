# Fellow Framework Roadmap — Road to 1.0.0

<p align="center">
  <img src="https://img.shields.io/badge/Fellow%201.0.0%20Stable-March%2013%2C%202027-FEA800?style=for-the-badge" alt="Fellow 1.0.0 Stable — March 13, 2027">
</p>

## Mark your calendar: March 13, 2027

**The countdown is officially on.** On **March 13, 2027 (`2027-03-13`)**, **Fellow Framework 1.0.0 Stable** launches to the world — the first production-hardened, AI-agent-first TypeScript framework built from day one so coding agents and human engineers ship secure, multi-tenant software together without guesswork.

**Fellow has been in beta since December 24, 2026.** Nitro 3 is stable, applications run in production on Fellow, and the public contract is frozen: every contract, diagnostic ID, CLI JSON schema and MCP tool that exists today keeps working. On **March 13, 2027** it locks in under strict semantic versioning.

> **What the beta does not say.** Three validations are the condition to enter the release candidate ([ADR 0049](packages/core/docs/adr/0049-beta-with-validations-to-do.md)), and none is complete. A module built and published by an external author and a security review have not been done. The measurement with real agents has a first round, with tasks too small to decide what it was made to decide ([results](benchmarks/agent/README.md)).

---

## Milestones to March 13, 2027

| Phase | Channel | Focus | Stability |
|---|---|---|---|
| **1. Alpha (done)** | `1.0.0-alpha.1` to `alpha.60` | Real-world pilot apps, agent-first contract completions, zero-Vite Bun + Nitro 3 SSR, multi-tenant security hardening, 5-layer agent architecture (`.agents/` + `.claude/`), 24 MCP tools | Ended on December 24, 2026 |
| **2. Beta (now)** | `1.0.0-beta.N` | Stable Nitro 3 and Bun pinned, public contract frozen, the additions below as previews, and the three validations: real-agent measurements (`benchmarks/agent`), a third-party module published end-to-end, an external security review | Nothing that exists breaks; what is new is marked preview |
| **3. Release Candidate** | `1.0.0-rc.N` | Starts when the three validations are done: production soak testing, zero-downtime migration and upgrade verification | Release-blocking fixes only |
| **4. Stable Launch — March 13, 2027** | **`1.0.0`** | **Public 1.0.0 Stable launch** — locked contracts, semver guarantee, full docs and agent ecosystem | Strict semantic versioning |

---

## Planned for the beta

One release each, as previews. What does not fit before the release candidate moves to 1.1; the date does not move for it.

- **`fellow check` reads the whole system** (in `beta.2`)**:** the code, the migrations and the database catalog checked against each other, from route to table, row-level security and queue.
- **Contracts proven by generated cases** (in `beta.3`)**:** property-based tests derived from the contracts each route already declares.
- **Declared intent** (in `beta.4`)**:** a module says that an entity is searchable or what kind of work a job does, and Fellow chooses the index and the retries. A declared cache was written too and moves to 1.1 ([ADR 0052](packages/core/docs/adr/0052-intent-declared.md) says why).
- **Operations next to the application** (in `beta.5`)**:** backup, alerts and spending limits declared in `app.ts`, checked and shown by the CLI.

---

## What is already shipped

Everything below is live today on npm under `@fellowframework/*` (`bunx @fellowframework/cli@latest new my-app --template saas`):

- **Runtime & contracts:** Bun-only execution (no Node.js, no Vite), Nitro 3, Zod 4 compiled fast path + Standard Schema support, `defineRoute` (JSON + custom `contentType`), `definePage` (Inertia v3, `redirect()`, per-page `ssr`, `document.head` deduplication), OpenAPI 3.2.1 (`fellow openapi` & opt-in `/__fellow/openapi.json`), `trailingSlash`, 3-phase middleware (`before-auth`, `after-auth`, `after-input`).
- **Front ends:** First-class **Vue 3** (`@fellowframework/vue`), **React 19** (`@fellowframework/react`) with opt-in SSR hydration, and **Astro** (`@fellowframework/astro`), plus `<fellow-ask>` (`@fellowframework/ask`) with WebMCP and HTTP `/mcp`.
- **Multi-tenant security:** Forced PostgreSQL 19 RLS, tenant registry, `apiKeyBearer` service keys, `jwksBearer` & hardened `userinfoBearer` (negative cache + per-IP failure caps), pre-auth IP rate limiting, CHIPS `SameSite=None; Partitioned` sessions, CSP `frame-ancestors`, hash-chained audit log, quotas, feature flags, retention, `safeFetch`, cross-tenant `checkIsolation`, and `checkContracts` with drawn values.
- **Operations & modules:** Transactional PostgreSQL queues, outbox events, durable workflows with compensations, per-tenant cron, SSE channels, Web Operations Dashboard (`/__fellow/ops`), backups/restore with human approval, per-tenant module activation, entitlements, and Ed25519-signed module registries.
- **Agent-native engineering:** 68 Architecture Validator rules (`FW-*`), 5-layer `.agents/` & `.claude/` customization with deterministic hooks (`fellow hook`), 11-language + 1-hop AST `fellow context --pack`, optional hybrid semantic context search (`fellow context --semantic`, opt-in embeddings with lexical fallback) and pgvector `vectorSearch()` under forced RLS, Task Planner + Evidence Reports, interactive `[y/N]` human approvals, native `bun check` + TS 7.1 `contentMappers`, `fellow schema`, `fellow dev:status`, and 24 compact-JSON MCP tools.

---

## Remaining before 1.0.0 Stable (March 13, 2027)

- **Real-agent benchmark suite:** publishing measured token, tool-call, and correction-cycle numbers comparing agents with and without Fellow's rules (`benchmarks/agent`, [ADR 0014](packages/core/docs/adr/0014-agent-first-code-principles.md)). A first small run (Claude Code headless, Sonnet and Haiku, the `fellow mcp` server on and off, one run per cell) is in `benchmarks/agent/results/*-mini-*.json` and [ADR 0038](packages/core/docs/adr/0038-harness-independent-guarantees-and-measured-agent-context.md): Claude Code defers MCP tool definitions and agents used the CLI almost exclusively. Five rounds with Fellow's code rules on and five with them off (Sonnet) are in [`benchmarks/agent`](benchmarks/agent/README.md): no rule spoke in any of them, so they do not say whether the rules help. Still to come: larger tasks, other harnesses and model tiers.
- **Hosted public module registry & key revocation:** moving beyond self-hosted static/HTTP registries to an official public registry with publisher key revocation ([ADR 0011](packages/core/docs/adr/0011-registry-distribution.md)).
- **A module from an external author:** someone outside the project builds, signs and publishes a module following only the documentation (`fellow docs publishing`).
- **Security review:** by someone who did not write the framework.

---

## Follow the countdown

- Try it now: `bunx @fellowframework/cli@latest stack` or `bunx @fellowframework/cli@latest new my-app --template saas`
- Track every step: [CHANGELOG.md](CHANGELOG.md) · [Releases](https://github.com/FellowFramework/fellow/releases) · [fellow.run](https://fellow.run)
- Versioning contract: [`fellow docs versioning`](packages/core/docs/versioning.md) · [ADR 0013](packages/core/docs/adr/0013-versioning-strategy.md)

**See you on March 13, 2027. Never build alone.**
