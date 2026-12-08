# Upgrading Fellow

Read the notes of every version you cross. Pre-releases (alpha, beta, rc) may break between any two versions;
from 1.0.0 on only major versions break. The CLI does the mechanical part:

```bash
# Vue projects (replace @fellowframework/vue with @fellowframework/react for React projects; omit both for API-only):
bun add @fellowframework/core@alpha @fellowframework/vue@alpha
bun add -d @fellowframework/build@alpha @fellowframework/cli@alpha
fellow upgrade:check            # what is compatible, what can be rewritten, which notes apply
fellow upgrade --dry-run        # review the plan
fellow upgrade                  # rewrite module `fellow` ranges, @fellowframework/* dependencies, installed agent skills, add .mcp.json
bun install
fellow migrate
fellow check --tests
```

`fellow upgrade` only edits files you own:

- the `fellow` range of local modules (for example `^1.0.0-alpha.0` → `^1.0.0-beta.0`) — review the module against the notes below first;
- `@fellowframework/*` ranges in `package.json` older than the CLI (never `workspace:` ones; a range newer than the CLI,
  or one it cannot compare, is left as it is with FW-UPG-003);
- skills installed with `fellow skills:install`, so agents do not learn outdated commands;
- `.mcp.json`, created when the project has none, so MCP clients find `fellow mcp` (an existing one is left alone).

Modules installed from a registry (listed in `fellow.lock.json`) are never rewritten: their publisher declares
compatibility. If one does not support the new version, `upgrade:check` reports FW-UPG-001; install a compatible
version (`fellow module:outdated`, `fellow module:install <id> --upgrade`) or wait for the publisher before
upgrading. Ranges that are not a simple caret (`>=0.5 <0.6`, `~0.6.1`) are reported too, to change by hand.

## 1.0.0-alpha.25

- Fonts named by relative `url()` in stylesheets are separate files now, no longer `data:` URLs in the CSS (ADR 0030).
  If you moved fonts to `public/` only to keep the stylesheet small, either way works.
- `/_fellow/*` is served with a one-year immutable cache. If a CDN or proxy in front set its own rule for those paths,
  it can stay or go.
- `fellow dev` no longer serves `.env`, other dotfiles, `node_modules`, the root `storage/`, build output, keys or
  certificates. An application module that imported one of those from the browser now gets `404`; such a file should
  not reach the browser.

## 1.0.0-alpha.24

- **Behind proxies, the client IP comes from the right of `X-Forwarded-For`** (ADR 0029). With one proxy
  (`FELLOW_TRUST_PROXY=true`) nothing changes, except that addresses a client writes into the header no longer count.
  With a CDN in front of the proxy, set `FELLOW_TRUST_PROXY=2`. Values other than `true`, `false` or a number now fail
  `fellow doctor` and `getEnv()`.
- Stylesheet URLs starting with `/` (`url("/fonts/x.woff2")`) are kept as written by `fellow build`, as in dev: the file
  is served from `public/`. If you linked a separate stylesheet only to work around this, you can import it again.
- Nothing else to change.

## 1.0.0-alpha.23

- `fellow make:auth --oidc` adds the OIDC variables to `.env.example`; copy them to `.env`.
- `fellow dev` picks up new and deleted page components, reloads open tabs after a route file is added or removed, and
  stops cleanly with a browser tab open. Nothing to change.

## 1.0.0-alpha.22

- `fellow doctor` now validates each module's `config.ts`. A project with a module whose required variables are empty
  (for example `modules/oidc` right after `make:auth --oidc`) fails the doctor with exit code 3 until they are set in
  `.env`; scripts that expect `fellow doctor` to pass need those variables.
- Browser visits to unknown URLs get an HTML `404` page; API clients still get JSON. Set `errorPage` in `app.ts` to use
  your own page component (`fellow docs pages`).
- `createTestApp()` clears cached configuration. A test that changes a variable after creating the app still calls
  `config.reset()` (`fellow docs testing`).
- New projects get `public/favicon.svg`; existing ones can add it with
  `<link rel="icon" type="image/svg+xml" href="/favicon.svg" />` in `index.html`.

## 1.0.0-alpha.21

- Clean republication of `1.0.0-alpha.20` with all OIDC, 404, localization and documentation fixes.

## 1.0.0-alpha.20

- **OIDC empty secret & HTTPS proxy fixes:** `defineConfig()` and `getEnv()` now treat empty string environment variables (`KEY=` in `.env`) as unset so optional fields such as `OIDC_CLIENT_SECRET=` no longer throw `config.invalid` (`500`); `createOidcClient().exchange()`/`callback()` now reconstruct the callback URL from `redirectUri` + query parameters so HTTPS reverse proxies terminating TLS never send `http://` to the token endpoint; generated `modules/oidc/tests/oidc.test.ts` sets isolated test values explicitly and passes even right after `cp .env.example .env`.
- **Real 404 on unknown paths:** `@fellowframework/build` disables Nitro's catch-all HTML renderer (`renderer: false`), so unknown routes and missing `/_fellow/*` assets return `404` instead of `200 text/html`.
- **Localized Welcome screens (`--locale`):** `fellow new --locale pt-BR|es` now localizes the initial `Welcome.vue` / `Welcome.tsx` screens in addition to `index.html`, `make:resource --page`, and `make:auth`.
- **DX & docs polish:** `errors.forbidden(code, message)` now supports custom 403 error codes alongside `errors.forbidden(permission?)`; removed the baked-in HTTP `HEALTHCHECK` from the shared multi-stage `Dockerfile` in `deployment.md` so `bun fellow work` containers are never marked `unhealthy`; removed the trailing comment from `docker/postgres-init.sql`; updated the upgrade command in `upgrading.md` to include `@fellowframework/build` and note `@fellowframework/react`.

## 1.0.0-alpha.19

- **Breaking for tests on apps with `moduleActivation: true`:** `createTestApp()` now respects `app.ts`'s `moduleActivation` whenever a database is configured (instead of silently turning it off). Activate non-core modules for test tenants with `await app.activate(tenantId, 'my_module')` (or pass `moduleActivation: false` explicitly if testing without activation).
- **Security default:** `fellow build` now omits client source maps in production (`sourcemap: 'none'`). Pass `--sourcemap linked` or `--sourcemap external` only when you intentionally need source maps.
- **External signed webhooks:** declare `signature: 'external'` on `access: 'public', tenant: 'none'` routes to bypass Bearer auth, accept vendor `+json` / raw content types, verify signatures against `rawBody` (or `await request.text()`), and satisfy `FW-ROUTE-005` (`FW-ROUTE-012` ensures `signature: 'external'` is only used on public tenantless routes).
- **OIDC:** `createOidcClient().callback()` now enriches claims from `userinfo_endpoint` by default (`userinfo: false` opts out), `exchange()` returns both claims and tokens, `clientSecret` is optional (PKCE), and `fellow make:auth --oidc` (and `--stack` with `auth: 'oidc'`) generates a working `modules/oidc/` module.
- **Public real-time channels:** `defineChannel({ access: 'public', authorize })` allows unauthenticated visitors (such as waiting rooms) to subscribe to `/__fellow/events` with custom token verification; `useChannel` / `subscribeChannel` accept `query` parameters.
- **Docker Compose & `pgvector`:** generated `docker-compose.yml` now mounts PostgreSQL 18+/19 data at `/var/lib/postgresql`, binds local ports to `127.0.0.1`, defaults to `pgvector/pgvector:pg19` (opt out with `--pgvector false`), and creates `CREATE EXTENSION IF NOT EXISTS vector;` in `docker/postgres-init.sql`.
- **DX & generators:** `fellow dev` now bundles CSS-only npm packages as style injectors and ignores non-app paths (`docs/`, `qa/`, `README.md`, tests); `audit: true` records created `output.id` (and supports custom `audit: { action, resourceId }`); `redirect(url, status?)` is exported from `@fellowframework/core`; `make:factory` infers fields from entities; `--locale en|pt-BR|es` localizes generated UI; `fellow token --role` encodes roles.

## 1.0.0-alpha.18

- `@fellowframework/ask` now includes built-in cross-lingual technical query expansion (Portuguese, Spanish, French, German, Italian, Russian, Chinese, Japanese, Korean), `extraStopWords`, and default retrieval limit of 5 sections;
- `fellow docs database`, `fellow docs getting-started`, and `fellow docs dependencies` explicitly document supported runtime/database versions and `pgvector` (`pgvector/pgvector:pg19`) with forced Row-Level Security.

## 1.0.0-alpha.17

- 5-layer AI-agent architecture for Antigravity and Claude Code ([ADR 0027](adr/0027-layered-agent-architecture.md)): scoped `.agents/rules/` & `.claude/rules/`, 8 official skills (new `fellow-docs` and `fellow-security` with negative triggers), deterministic `fellow hook` (`PreToolUse` / `Stop` / `SessionStart`), isolated verifier/security/docs subagents, `fellow agent:setup`, `fellow agent:check` (`FW-AGENT-001`..`FW-AGENT-006`) and `fellow_agent_check` (20 MCP tools total);
- `@fellowframework/core/edge` (`createEdgeAuth` Google OIDC + GitHub OAuth 2.0 PKCE, `createCommentsHandler`, `COMMENTS_PG_SCHEMA`), PostgreSQL 19 `createPostgresCommentStore` + `ensureCommentsSchema`, `<fellow-comments>` (`@fellowframework/ask/comments`) and `noindexPrefixes` in `@fellowframework/astro/headers` ([ADR 0026](adr/0026-edge-oauth-and-fellow-comments.md));
- CLI `--json`, `createMcpEndpoint` and WebMCP now output compact 1-line JSON by default (pass `--pretty` for indented CLI output);
- run `fellow agent:setup --dry-run` (or `fellow upgrade`) to adopt or refresh `.agents/` and `.claude/`.

## 1.0.0-alpha.16

- opt-in server-side rendering with client hydration (`ssr: true` in `app.ts`, or `src/ssr.ts` / `src/ssr.tsx` via
  `@fellowframework/vue/ssr` and `@fellowframework/react/ssr`) inside Bun/Nitro 3 with zero Vite or Node.js ([ADR 0024](adr/0024-ssr-hydration-multilingual-context-and-ops-dashboard.md));
- opt-in auth-protected Web Operations Dashboard (`opsDashboard: true` in `app.ts` → `/__fellow/ops` and `/__fellow/ops.json`);
- 11-language (`en`, `zh`, `de`, `ja`, `hi`, `fr`, `ru`, `it`, `pt`, `ko`, `es`) + 1-hop AST import expansion in
  `fellow context` and `<fellow-ask>`, compact JSON responses in `fellow mcp`, and automatic TypeScript 7.1
  `contentMappers` detection (`tsc --noEmit --runExternalCode`) in `fellow check`;
- run `fellow upgrade` to refresh installed skills.

## 1.0.0-alpha.15

- new first-class `@fellowframework/react` Inertia v3 adapter over React 19.3 ([ADR 0023](adr/0023-react-inertia-native-typecheck-and-runtime-mcp.md));
- `fellow check` now uses Bun's native Go-based `bun check` by default (`FELLOW_TYPECHECKER=tsc` restores `tsc`) and
  supports `--tests --affected`; add `declare module '*.css' {}` to `src/env.d.ts` if your app imports CSS files directly;
- live dev server telemetry (`fellow dev:status`, `fellow_dev_status`) and read-only PostgreSQL 19 catalog/RLS
  introspection (`fellow schema`, `fellow_schema`, 19 MCP tools total);
- run `fellow upgrade`.

## 1.0.0-alpha.13

- Stack Advisor (`fellow stack`, `fellow_plan_stack`), `astro`/`react`/`api` templates, PostgreSQL 19 default, and lean
  assistant-aware permanent instruction files (`CLAUDE.md`, `QWEN.md`, `AGENTS.md`, `GEMINI.md`) ([ADR 0022](adr/0022-stack-advisor-and-blueprints.md));
- run `fellow upgrade`.

## 1.0.0-alpha.8

- new applications have `.mcp.json`, declaring `fellow mcp` for MCP clients; `fellow upgrade` adds it to older ones;
- `fellow mcp` stops a call past `FELLOW_MCP_TIMEOUT_MS` or cancelled by the client (`FW-MCP-001`), returns long
  results as JSON with a preview (`FELLOW_MCP_MAX_CHARS`), passes free text after `--` and returns the cause when the
  CLI fails;
- `fellow intel --module <id>` (and `module` in the `fellow_intel` tool) maps one module;
- after `--`, every CLI argument is positional, including `--json` and `--cwd`;
- documentation is also served by a public MCP server at https://fellow.run/mcp;
- run `fellow upgrade`.

## 1.0.0-alpha.5

- route and page contracts and `useForm` accept any Standard Schema (Zod, ArkType, Valibot); Zod stays the default
  ([ADR 0019](adr/0019-standard-schema-compiled-zod.md));
- Zod schemas are compiled on the server on first use (`z.compile`): same results, faster. `FELLOW_ZOD_COMPILE=0`
  turns it off;
- a route whose `output` mismatches now reports the validation issues as the error cause instead of a ZodError;
- run `fellow upgrade`.

## 1.0.0-alpha.2

First release on npm. The packages moved from `@fellow/*` to the `@fellowframework` scope:

- replace `@fellow/` with `@fellowframework/` in `package.json` and in every import, then run `bun install`;
- run `fellow upgrade`.

## 1.0.0-alpha.1

First pre-release of Fellow 1.0:

- modules and applications declare `fellow: ^1.0.0-alpha.0`, which accepts every later pre-release and the final
  1.x (`^1.0.0` would reject pre-releases);
- run `fellow upgrade`, then `fellow migrate`.
