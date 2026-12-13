# Fellow Framework Roadmap — Road to 1.0.0

<p align="center">
  <img src="https://img.shields.io/badge/Fellow%201.0.0%20Stable-March%2013%2C%202027-FEA800?style=for-the-badge" alt="Fellow 1.0.0 Stable — March 13, 2027">
</p>

## Mark your calendar: March 13, 2027

**The countdown is officially on.** On **March 13, 2027 (`2027-03-13`)**, **Fellow Framework 1.0.0 Stable** launches to the world — the first production-hardened, AI-agent-first TypeScript framework built from day one so coding agents and human engineers ship secure, multi-tenant software together without guesswork.

Every alpha we ship right now is forged against real multi-tenant production workloads, real PostgreSQL 19 row-level security, and real AI coding agents operating the full engineering loop (`understand → plan → change → verify → report → approve`). By **March 13, 2027**, every contract, diagnostic ID, CLI JSON schema, and MCP tool locks in under strict semantic versioning.

> **Why jump in early?** Early builders get the full Bun + Nitro 3 + PostgreSQL 19 + Vue 3 / React 19 / Astro stack today — and directly shape the final 1.0.0 contracts before the freeze.

---

## Milestones to March 13, 2027

| Phase | Channel | Focus | Stability |
|---|---|---|---|
| **1. Alpha (Now)** | `1.0.0-alpha.N` | Real-world pilot apps, agent-first contract completions, zero-Vite Bun + Nitro 3 SSR, multi-tenant security hardening, 5-layer agent architecture (`.agents/` + `.claude/`), 20 MCP tools | Rapid iteration; breaking changes documented with automatic `fellow upgrade` codemods |
| **2. Beta** | `1.0.0-beta.N` | Real-agent benchmark measurements (`benchmarks/agent`), independent third-party module publishing end-to-end, external security review, public contract freeze | Public contracts frozen; fixes and validation feedback only |
| **3. Release Candidate** | `1.0.0-rc.N` | Final pinning on stable Nitro 3 and Bun releases, production soak testing, zero-downtime migration and upgrade verification | Release-blocking fixes only |
| **4. Stable Launch — March 13, 2027** | **`1.0.0`** | **Public 1.0.0 Stable launch** — locked contracts, semver guarantee, full docs and agent ecosystem | Strict semantic versioning |

---

## What is already shipped in Alpha

Everything below is live today on npm under `@fellowframework/*` (`bunx @fellowframework/cli new my-app --template saas`):

- **Runtime & contracts:** Bun-only execution (no Node.js, no Vite), Nitro 3, Zod 4 compiled fast path + Standard Schema support, `defineRoute` (JSON + custom `contentType`), `definePage` (Inertia v3, `redirect()`, per-page `ssr`, `document.head` deduplication), OpenAPI 3.2.1 (`fellow openapi` & opt-in `/__fellow/openapi.json`), `trailingSlash`, 3-phase middleware (`before-auth`, `after-auth`, `after-input`).
- **Front ends:** First-class **Vue 3** (`@fellowframework/vue`), **React 19** (`@fellowframework/react`) with opt-in SSR hydration, and **Astro** (`@fellowframework/astro`), plus `<fellow-ask>` (`@fellowframework/ask`) with WebMCP and HTTP `/mcp`.
- **Multi-tenant security:** Forced PostgreSQL 19 RLS, tenant registry, `apiKeyBearer` service keys, `jwksBearer` & hardened `userinfoBearer` (negative cache + per-IP failure caps), pre-auth IP rate limiting, CHIPS `SameSite=None; Partitioned` sessions, CSP `frame-ancestors`, hash-chained audit log, quotas, feature flags, retention, `safeFetch`, and cross-tenant `checkIsolation`.
- **Operations & modules:** Transactional PostgreSQL queues, outbox events, durable workflows with compensations, per-tenant cron, SSE channels, Web Operations Dashboard (`/__fellow/ops`), backups/restore with human approval, per-tenant module activation, entitlements, and Ed25519-signed module registries.
- **Agent-native engineering:** 56 static Architecture Validator rules (`FW-*`), 5-layer `.agents/` & `.claude/` customization with deterministic hooks (`fellow hook`), 11-language + 1-hop AST `fellow context --pack`, Task Planner + Evidence Reports, interactive `[y/N]` human approvals, native `bun check` + TS 7.1 `contentMappers`, `fellow schema`, `fellow dev:status`, and 20 compact-JSON MCP tools.

---

## Remaining before 1.0.0 Stable (March 13, 2027)

- **Real-agent benchmark suite:** publishing measured token, tool-call, and correction-cycle numbers comparing agents with and without Fellow's rules (`benchmarks/agent`, [ADR 0014](packages/core/docs/adr/0014-agent-first-code-principles.md)). A first small run (Claude Code headless, Sonnet and Haiku, the `fellow mcp` server on and off, one run per cell) is in `benchmarks/agent/results/*-mini-*.json` and [ADR 0038](packages/core/docs/adr/0038-harness-independent-guarantees-and-measured-agent-context.md): Claude Code defers MCP tool definitions and agents used the CLI almost exclusively. Still to come: repeated runs, other harnesses and model tiers, and Fellow's rules on and off.
- **Semantic search with embeddings:** optional zero-install / local embeddings behind the existing `fellow context` interface ([ADR 0025](packages/core/docs/adr/0025-zero-install-semantic-search-strategy.md)).
- **Hosted public module registry & key revocation:** moving beyond self-hosted static/HTTP registries to an official public registry with publisher key revocation ([ADR 0011](packages/core/docs/adr/0011-registry-distribution.md)).
- **Stable upstream foundation pinning:** pinning final stable Nitro 3 and Bun releases ahead of the `1.0.0-rc` window ([ADR 0013](packages/core/docs/adr/0013-versioning-strategy.md)).

---

## Follow the countdown

- Try it now: `bunx @fellowframework/cli stack` or `bunx @fellowframework/cli new my-app --template saas`
- Track every step: [CHANGELOG.md](CHANGELOG.md) · [Releases](https://github.com/FellowFramework/fellow/releases) · [fellow.run](https://fellow.run)
- Versioning contract: [`fellow docs versioning`](packages/core/docs/versioning.md) · [ADR 0013](packages/core/docs/adr/0013-versioning-strategy.md)

**See you on March 13, 2027. Never build alone.**
