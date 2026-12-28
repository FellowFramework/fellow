# CLI

Every command accepts `--json`, `--pretty` and `--cwd <dir>`. With `--json` the output is one compact JSON line (up to about 45% shorter than indented, for agents and pipelines; add `--pretty` for indented output):

```json
{ "ok": true, "command": "check", "exitCode": 0, "data": {}, "diagnostics": [] }
```

stdout then holds that object and nothing else: logs the application writes while the command runs (a job's
`log.info` during `fellow work --once --json`, for example) go to stderr as JSON lines. `fellow mcp` does the same,
since stdout carries the MCP protocol.

This page lists all 124 CLI commands (plus `help` and `version`) with their arguments and options. The same reference is available in your terminal via `fellow help [command]` (or `fellow help --json`).

## Global options

| Option | Type | Description |
|---|---|---|
| `--json` | boolean | Print a single compact JSON object: { ok, command, exitCode, data, diagnostics }. |
| `--pretty` | boolean | Pretty-print --json output with indentation (for human inspection). |
| `--cwd <dir>` | string | Project directory. Default: nearest directory containing modules/. |
| `--help`, `-h` | boolean | Print usage and options for the given command. |
| `--version` | boolean | Print the installed Fellow Framework version. |

Global options are accepted anywhere before `--`. Everything after `--` is treated as a positional argument so free text (search queries, task requests) is never parsed as an option.

## Exit codes

| Code | Meaning |
|---|---|
| 0 | Success |
| 1 | Problems found: diagnostics, failing tests, generator conflicts |
| 2 | Invalid usage |
| 3 | Environment not ready: variables, database, missing tools |
| 70 | Internal error (a bug in Fellow) |

## Project and development

Built-in helpers (`fellow help [command]`, `fellow version`) plus commands for creating, developing, validating, migrating, inspecting and upgrading a Fellow project.

### `fellow help`

List all CLI commands, or print the full usage, arguments and options of one command (machine-readable with `--json`).

```bash
fellow help [command]
```

### `fellow version`

Print the installed Fellow Framework version (also available via `--version`).

```bash
fellow version
```

### `fellow new`

Create a new Fellow application.

```bash
fellow new <name> [--template web|saas|astro|api|module] [--frontend vue|react] [--stack <file-or-json>] [--locale en|pt-BR|es] [--assistants claude,codex,qwen,gemini] [--module <id>] [--dir <path>]
```

- `--template <value>` — Application template: web, saas, astro, api, module (shorthands: vue, react). Default: web (or inferred from --stack).
- `--frontend <value>` — Front-end adapter for web, saas and module templates: vue (default) or react.
- `--stack <value>` — Path to a blueprint JSON file (from `fellow stack --write`) or inline StackAnswers JSON.
- `--locale <value>` — UI language for generated pages: en (default), pt-BR, or es.
- `--assistants <value>` — AI coding assistants to generate instruction files for: claude,codex,qwen,gemini, all, or none.
- `--module <value>` — Module id for --template module. Default: the application name.
- `--dir <value>` — Target directory. Default: ./<name>.
- `--workspace` — Depend on Fellow through workspace:* (developing Fellow itself).
- `--dry-run` — Show the plan without writing files.
- `--force` — Overwrite existing files.

### `fellow stack`

Plan a new Fellow stack or evolve the current project interactively or via --json.

```bash
fellow stack [--answers <json-or-file>] [--kind ...] [--frontend ...] [--database ...] [--defaults] [--write <file>]
```

- `--answers <value>` — JSON object or path to a JSON file with partial answers or an existing blueprint.
- `--name <value>` — Project name (lowercase letters, digits, hyphens).
- `--kind <value>` — Project kind: site, web-app, saas, api, module.
- `--frontend <value>` — Front end: vue, astro, react, none.
- `--database <value>` — Database: postgres, none.
- `--pgvector <value>` — Include pgvector in local PostgreSQL image and init script: true (default) or false.
- `--tenancy <value>` — Tenancy: none, multi.
- `--auth <value>` — Authentication: none, sessions, bearer, oidc.
- `--cache <value>` — Cache backend: none, memory, postgres, redis (any server with its protocol: Redis, Valkey, KiviDB).
- `--storage <value>` — File storage: none, local, s3.
- `--notifications <value>` — Comma-separated channels: database,smtp,webhook (or none).
- `--operations <value>` — Comma-separated background ops: jobs,workflows,schedules,realtime (or none).
- `--knowledge <value>` — Built-in knowledge endpoint: none, docs, docs+contracts.
- `--ask <value>` — Include @fellowframework/ask (<fellow-ask>, WebMCP/MCP): true or false.
- `--telemetry <value>` — Telemetry: none, otel.
- `--deploy <value>` — Deploy target: aot-binary, bun-server, compiled-binary, static, cloudflare-static.
- `--scale <value>` — Scale profile: single-instance, multi-instance.
- `--docker <value>` — Generate local docker-compose.yml when services need it: true or false.
- `--assistants <value>` — AI coding assistants to generate instruction files for: claude,codex,qwen,gemini, all, or none.
- `--defaults` — Fill unanswered questions with sensible defaults and return a ready blueprint.
- `--write <value>` — Write the resulting blueprint JSON to this file (e.g. stack.json or .fellow/stack.json).
- `--fresh` — Plan a new project even when run inside an existing Fellow directory.

### `fellow dev`

Start the development server: Nitro and the Fellow module server on Bun, with state-preserving HMR.

```bash
fellow dev [--port 3000] [--host localhost] [--allow app.test,192.168.1.0/24] [--no-hmr]
```

- `--port <value>` — Port. Default: PORT or 3000.
- `--host <value>` — Hostname. Default: localhost.
- `--allow <value>` — Host names, IP addresses or CIDR ranges the server answers besides this computer, separated by commas (a name in the hosts file, a phone; for a proxy on this computer, its public name and 127.0.0.1).
- `--no-hmr` — Reload the page on every change instead of hot updates.

### `fellow dev:status`

Inspect the running `fellow dev` server: health, rebuilds, HMR updates and recent bundling/browser errors.

```bash
fellow dev:status [--errors] [--limit 50]
```

- `--errors` — Only return recent errors.
- `--limit <value>` — Maximum events/errors to return. Default: 50.

### `fellow build`

Build for production as a native Bun AOT executable (default, .output/aot/), a Bun server (.output/, --profile production), a JIT executable (--profile compiled), or static files (--preset static).

```bash
fellow build [--profile aot|production|compiled] [--trim] [--target bun-linux-x64] [--preset bun|static] [--sourcemap none|external|linked]
```

- `--profile <value>` — aot (default: single executable compiled to machine code ahead of time, experimental in Bun 1.5), production (.output/ run by Bun), or compiled (single JIT executable, experimental).
- `--trim` — With --profile aot or compiled: remove the Bun and Node.js APIs the application never calls (smaller executable, experimental; ignores bunfig.toml).
- `--target <value>` — Executable target for --profile compiled, e.g. bun-linux-x64. Not available with --profile aot.
- `--preset <value>` — Nitro preset. Default: bun. static: public pages as HTML files in .output/public, no server.
- `--sourcemap <value>` — Client source maps in production: none (default), external, or linked.

### `fellow deploy`

Put the commit in production with the command app.ts declares (`operations.deploy.run`), after a person approves it.

```bash
fellow deploy [--check]
```

- `--check` — Only say whether this commit is approved (exit 0) or not (exit 1). For the first line of a deploy script or a CI job.

### `fellow types`

Generate src/fellow.gen.ts: route table and types for the browser client (Vue or React), from the contracts.

```bash
fellow types
```

### `fellow check`

Run the Architecture Validator, the type checker, the linter (`[lint]` in bunfig.toml), the search for written secrets and the comparison of the code with the database (and tests with --tests).

```bash
fellow check [--tests [--affected [--since <ref>]] [--parallel] [--aot]] [--strict] [--no-types]
```

- `--tests` — Also run the test suite.
- `--affected` — With --tests, run only tests affected by git changes.
- `--since <value>` — Git reference for --affected. Default: HEAD.
- `--parallel` — With --tests, run test files in parallel using `bun test --parallel`: job queues and database connections are split, the database is shared.
- `--aot` — With --tests, compile the tests and the code they import to machine code, as `fellow build` does, and run that: what differs from the interpreter shows here, and not in production (experimental in Bun).
- `--strict` — Treat warnings as failures. New projects do, in `bun run check` and in their CI.
- `--no-types` — Skip the type checker, and the rules that read the code through the compiler.

### `fellow doctor`

Diagnose the environment: runtime, configuration, database, migrations and modules.

```bash
fellow doctor
```

### `fellow migrate`

Apply pending migrations in dependency order, and say which waiting jobs and workflows this release does not understand.

```bash
fellow migrate [--dry-run] [--allow-destructive]
```

- `--dry-run` — Show what would run.
- `--allow-destructive` — Run destructive migrations that a person approved with `fellow approve migration.destructive <file>`.

### `fellow migrate:status`

Show the state of every migration.

```bash
fellow migrate:status
```

### `fellow schema`

Read-only PostgreSQL 19 catalog introspection: tables, columns, indexes, foreign keys and row-level security policies.

```bash
fellow schema [--table <name>]
```

- `--table <value>` — Inspect a single table.

### `fellow db:explain`

Run a strictly read-only EXPLAIN (FORMAT JSON) with RLS and non-LEAKPROOF function checks.

```bash
fellow db:explain "<SELECT ...>" [--tenant <uuid>]
```

- `--tenant <value>` — Tenant UUID to bind via app.tenant_id inside the read-only transaction.

### `fellow db:query`

Run a strictly read-only SQL query locally with forced LIMIT, typed-array normalization and redaction.

```bash
fellow db:query "<SELECT ...>" [--tenant <uuid>] [--limit 50]
```

- `--tenant <value>` — Tenant UUID to bind via app.tenant_id inside the read-only transaction.
- `--limit <value>` — Maximum rows to return (1-200). Default: 50.

### `fellow intel`

Project Intelligence: a machine-readable map of modules, routes, schemas, permissions, tables and tests, and of what each route, page, schedule, job and workflow reads, writes and starts.

```bash
fellow intel [--module <id>] [--write]
```

- `--module <value>` — Only this module (the map of a large application can be long).
- `--write` — Also write the whole map to .fellow/intelligence.json.

### `fellow openapi`

Print the OpenAPI 3.2.1 document derived from the route contracts.

```bash
fellow openapi
```

### `fellow knowledge`

Print what the application knows about itself (docs/ and the contracts) as Markdown sections.

```bash
fellow knowledge [--source docs|contracts]
```

- `--source <value>` — Only one source: docs or contracts. Default: both.

### `fellow token`

Issue a short-lived access token for local development and manual testing.

```bash
fellow token --tenant <uuid> [--subject dev] [--permission a.b.c,d.e.f] [--role mod.admin] [--expires 1h]
```

- `--tenant <value>` — Tenant id (uuid) to bind the token to.
- `--subject <value>` — Subject. Default: dev.
- `--permission <value>` _(repeatable)_ — Permissions, comma-separated or repeated.
- `--role <value>` _(repeatable)_ — Roles, comma-separated or repeated (expanded into permissions by the server).
- `--expires <value>` — Lifetime, e.g. 15m, 1h. Default: 1h.

### `fellow upgrade:check`

Check compatibility with the installed Fellow version: module ranges, @fellowframework/* dependencies, agent skills; lists the release notes to read, and the checks and locks of a new project that this one has off.

```bash
fellow upgrade:check
```

### `fellow upgrade`

Apply the automatic upgrade changes (module `fellow` ranges, `@fellowframework/*` dependencies, installed skills), then print the release notes and what a new project has on and this one does not.

```bash
fellow upgrade [--dry-run]
```

- `--dry-run` — Show the plan without writing files.

## Agents, tasks and approvals

Context retrieval, task plans, Evidence Reports, human approvals, official skills, layered `.agents/` / `.claude/` setup, deterministic hooks and the stdio MCP server. See `fellow docs agents`.

### `fellow context`

Find the contracts, code, migrations, tests, docs and decisions relevant to a task; --pack returns excerpts with origin.

```bash
fellow context <terms...> [--limit 10] [--pack] [--budget 6000] [--task <id>] [--semantic]
```

- `--limit <value>` — Maximum number of results. Default: 10.
- `--pack` — Return a context pack: excerpts with file, line range and hash, within a token budget.
- `--budget <value>` — Token budget of the pack. Default: 6000.
- `--task <value>` — Use the request of a task as the query.
- `--semantic` — Blend BM25 with cached cosine similarity via bun:sqlite when FELLOW_EMBEDDINGS_URL is set.

### `fellow inspect`

Resolved types of what a file exports, from the TypeScript compiler: signatures, the shapes a route accepts and returns, and who uses each symbol.

```bash
fellow inspect <file> [--symbol <name>] [--refs] [--full]
```

- `--symbol <value>` — Only this export.
- `--refs` — List where each symbol is used (file and line).
- `--full` — Do not shorten long types.

### `fellow docs`

Read the framework documentation and architecture decisions shipped with the installed version.

```bash
fellow docs [topic]
```

### `fellow docs:check`

Detect outdated documentation: unknown commands, options, diagnostic ids, imports and paths.

```bash
fellow docs:check [paths...] [--framework]
```

- `--framework` — Check the framework documentation and skills instead of the project docs.

### `fellow test`

Run tests with a structured report, separating code, environment and infrastructure failures.

```bash
fellow test [files...] [--affected [--since <ref>] | --task <id>] [--failed] [--module <id>] [--cases] [--aot]
```

- `--affected` — Only tests of changed modules and of modules that depend on them (git changes, or the task baseline with --task).
- `--since <value>` — Git reference for --affected. Default: HEAD.
- `--task <value>` — Use the changes since the baseline of a task.
- `--failed` — Rerun the test files that failed in the last run.
- `--module <value>` — Only tests of this module.
- `--cases` — Include every test case in the report.
- `--aot` — Compile the tests and the code they import to machine code, as `fellow build` does, and run that: what differs from the interpreter shows here, and not in production (experimental in Bun).

### `fellow fix`

Apply mechanical, safe fixes for diagnostics (plan first with --dry-run).

```bash
fellow fix [--dry-run] [--no-types] [--id FW-...]
```

- `--dry-run` — Show the fixes without writing files.
- `--no-types` — Skip the type checker, which says what import is missing: one is written when only one place exports the name.
- `--id <value>` — Only fix diagnostics with this id. FW-SQL-008, FW-SQL-009 and FW-SQL-011, which change migrations, are fixed only when asked for by it, and need the database.

### `fellow rename`

Rename what a file declares, in every file that uses it (`.vue` too), through the compiler. Nothing is written when the new name breaks a type.

```bash
fellow rename <file> <name> <new-name> [--dry-run]
```

- `--dry-run` — Show the files that change without writing them.

### `fellow simulate`

Simulate proposed file changes in an isolated overlay (validator, approvals, types, affected tests) without touching disk.

```bash
fellow simulate (--file <path> [--content-file <src>] | --patch <json-file>) [--no-types]
```

- `--file <value>` — Project-relative path to simulate (reads content from --content-file or stdin).
- `--content-file <value>` — File holding the proposed content for --file.
- `--patch <value>` — JSON file containing { "files": [{ "path": "...", "content": "..." }] }.
- `--no-types` — Skip type checking on the overlay.

### `fellow task:new`

Start a task: record a baseline and write a plan skeleton with the context relevant to the request; with --test and --module/--file, a complete plan for a small change.

```bash
fellow task:new "<request>" [--module <id> --new-module <id> --file <path> --test "<test name>" ...]
```

- `--test <value>` _(repeatable)_ — Small change: a test that will prove it ("suite > name", part of it, a *.test.ts file, or a test directory). Repeat for more. Needs --module, --new-module or --file.
- `--module <value>` _(repeatable)_ — Small change: a module the change stays in. Repeat for more. Needs --test.
- `--new-module <value>` _(repeatable)_ — Small change: a module the change creates. Repeat for more. Needs --test.
- `--file <value>` _(repeatable)_ — Small change: a file or directory prefix outside modules included in scope (e.g. package.json, bun.lock, .agents/skills/). Repeat for more. Needs --test.

### `fellow task:check`

Validate a task plan: completeness, traceability, consistency with the project and predicted approvals.

```bash
fellow task:check <id>
```

### `fellow task:evidence`

Build the Evidence Report of a task from verifiable facts: diff, contracts, migrations, checks, tests, acceptance, approvals.

```bash
fellow task:evidence <id> [--no-tests] [--no-types]
```

- `--no-tests` — Do not run the tests (the report will say so).
- `--no-types` — Do not run the type checker (the report will say so).

### `fellow task:list`

List tasks and the status of their last Evidence Report.

```bash
fellow task:list
```

### `fellow approve`

Record a human approval interactively (for a specific action/target, a task, or all pending items), or list approvals with `fellow approve list`.

```bash
fellow approve [list | <task> | <migration.destructive|auth.change|entitlement.change|module.publish|module.uninstall|deploy.production|tenant.cross|secrets|backup.restore> <target>] [--reason "..."] [--pending]
```

- `--reason <value>` — Why the action is approved (recorded).
- `--pending` — With `fellow approve list`: list only pending approvals.

### `fellow approvals`

List recorded or pending human approvals.

```bash
fellow approvals [--pending] [--all]
```

- `--pending` — List only pending approvals detected from active tasks.
- `--all` — List both pending and recorded approvals.

### `fellow skills`

List the official agent skills (versioned workflows), or print one.

```bash
fellow skills [name]
```

### `fellow skills:install`

Copy the official skills into the project for agents that discover skills from a directory.

```bash
fellow skills:install [--target .agents/skills]
```

- `--target <value>` — Directory to install into. Default: .agents/skills (use .claude/skills for Claude Code).
- `--dry-run` — Show the plan without writing files.
- `--force` — Overwrite modified skills.

### `fellow agent:setup`

Generate the layered .agents/ (and optional .claude/) architecture: scoped rules, skills, custom subagents, and lifecycle hooks.

```bash
fellow agent:setup [--dry-run] [--force] [--no-hooks] [--no-skills] [--claude] | --gate [--dry-run]
```

- `--dry-run` — Show the plan without writing files.
- `--force` — Overwrite existing files with different content.
- `--no-hooks` — Skip generating lifecycle hook configs.
- `--no-skills` — Skip copying official skills.
- `--claude` — Also generate native Claude Code .claude/{rules,skills,agents,settings.json}.
- `--gate` — Check what an agent changed before its turn ends (`fellow hook stop --check`), as new projects do. Changes only the files of the hooks.

### `fellow agent:check`

Validate the layered .agents/ and .claude/ configuration (rules frontmatter, skills, custom subagent tools, hooks schema, and context budgets).

```bash
fellow agent:check [--strict]
```

- `--strict` — Treat warnings (such as context budget alerts) as failures.

### `fellow agent:budget`

Estimate the tokens the project puts in front of a coding agent before its first task: instruction files, always-on rules, skill and subagent descriptions, and the fellow MCP tools.

```bash
fellow agent:budget [--no-mcp]
```

- `--no-mcp` — Do not start `fellow mcp` to measure its tools.

### `fellow hook`

Execute a deterministic AI-agent lifecycle hook (reads JSON on stdin, prints Antigravity or Claude Code decision JSON on stdout).

```bash
fellow hook <pre-tool|stop|session-start> [--format auto|antigravity|claude] [--check [--limit <seconds>]]
```

- `--format <value>` — Output format: auto (default), antigravity, or claude.
- `--check` — With `stop`: run the check of the project on what the session changed, tests included, write the Evidence Report of its task, and send the agent back while it does not pass.
- `--limit <value>` — With `--check`: seconds it may take. Default: 240. Less than the `timeout` of the hook.

### `fellow mcp`

Start the Model Context Protocol server (stdio) exposing scoped, logged Fellow tools and the skills as prompts.

```bash
fellow mcp
```

## Tenancy, API keys, flags, audit and retention

Tenant lifecycle, quotas, cross-tenant exports, API keys, feature flags, hash-chained audit logs and data retention. See `fellow docs tenancy` and `fellow docs auth`.

### `fellow tenant:create`

Register a tenant (organization) in the tenant registry.

```bash
fellow tenant:create <slug> --name "City of X" [--domain a.example,b.example] [--id <uuid>]
```

- `--name <value>` — Display name.
- `--domain <value>` — Comma-separated domains that belong to the tenant.
- `--id <value>` — Use an existing tenant id (e.g. data created before the registry).

### `fellow tenant:list`

List registered tenants.

```bash
fellow tenant:list
```

### `fellow tenant:suspend`

Suspend a tenant: its users get 403 tenant.suspended (with tenancy.verifyStatus).

```bash
fellow tenant:suspend <tenant>
```

### `fellow tenant:activate`

Reactivate a suspended tenant.

```bash
fellow tenant:activate <tenant>
```

### `fellow tenant:limits`

Show or set per-tenant quota limits (overrides the quota defaults).

```bash
fellow tenant:limits <tenant> [--set records.documents=1000,...] [--unset records.documents]
```

- `--set <value>` — Comma-separated quota=limit pairs.
- `--unset <value>` — Comma-separated quotas to reset to the default.

### `fellow tenant:export`

Export all of a tenant's data as NDJSON with a manifest (counts, SHA-256). Needs a human approval: fellow approve tenant.cross <tenant-id>.

```bash
fellow tenant:export <tenant> [--out storage/exports/<slug>-<date>]
```

- `--out <value>` — Output directory.

### `fellow apikey:create`

Create an API key for a tenant and show it once. In production, or in a database of another computer, a person confirms.

```bash
fellow apikey:create <name> --tenant <tenant> --permission <permission> [--role <role>] [--expires 90d]
```

- `--tenant <value>` — Tenant slug or id: the key only sees its data.
- `--permission <value>` _(repeatable)_ — What it may do: permissions of the modules, separated by commas or repeated.
- `--role <value>` _(repeatable)_ — Roles of the modules, whose permissions it gets, now and when they change.
- `--expires <value>` — When it stops: a time from now (12h, 90d) or a date (2027-12-31). Default: it does not expire.

### `fellow apikey:list`

API keys of a tenant: what each may do, when it was last used and when it ends. Never the key.

```bash
fellow apikey:list --tenant <tenant> [--all]
```

- `--tenant <value>` — Tenant slug or id: the key only sees its data.
- `--all` — Also the ones that were revoked.

### `fellow apikey:rotate`

Replace an API key by a new one with the same name and permissions, shown once. The old one stops at once.

```bash
fellow apikey:rotate <key> --tenant <tenant> [--expires 90d]
```

- `--tenant <value>` — Tenant slug or id: the key only sees its data.
- `--expires <value>` — When the new one stops: a time from now (12h, 90d) or a date (2027-12-31). Default: when the old one did.

### `fellow apikey:revoke`

Revoke an API key: the next request with it gets 401.

```bash
fellow apikey:revoke <key> --tenant <tenant>
```

- `--tenant <value>` — Tenant slug or id: the key only sees its data.

### `fellow flag:set`

Turn a feature flag on or off, globally or for one tenant, with an optional percentage rollout.

```bash
fellow flag:set <flag> (--on|--off|--clear) [--tenant <tenant>] [--rollout 25]
```

- `--on` — Enable.
- `--off` — Disable.
- `--clear` — Remove the setting (fall back to the global setting or the default).
- `--tenant <value>` — Tenant slug or id. Omit for the global setting.
- `--rollout <value>` — Percentage of tenants (0-100), global settings only.

### `fellow flag:list`

List feature flag settings.

```bash
fellow flag:list
```

### `fellow audit`

List a tenant's audit log, or verify its hash chain with --verify.

```bash
fellow audit <tenant> [--action x] [--actor y] [--limit 50] [--verify]
```

- `--action <value>` — Filter by action.
- `--actor <value>` — Filter by actor (subject).
- `--limit <value>` — Maximum entries. Default: 50.
- `--verify` — Recompute the hash chain and report tampering.

### `fellow retention:run`

Apply module retention policies for every tenant (or selected --tenant ids/slugs) now, FELLOW_AUDIT_RETENTION_DAYS to the audit log and FELLOW_OPERATIONS_RETENTION_DAYS (default 30) to finished jobs, workflows and events. `fellow work` already does it once a day.

```bash
fellow retention:run [--dry-run] [--tenant <id|slug>]
```

- `--dry-run` — Count rows that would be deleted.
- `--tenant <value>` _(repeatable)_ — Limit retention to specific tenant id(s) or slug(s) (repeatable).

## Modules and entitlements

Module validation, dependency graphs, per-tenant activation, entitlements and signed `.tgz` module packages. See `fellow docs modules`.

### `fellow module:validate`

Validate a single module against the architecture rules.

```bash
fellow module:validate <id>
```

### `fellow module:graph`

Show the module dependency graph and load order.

```bash
fellow module:graph
```

### `fellow module:schema`

JSON Schema of the module manifest (for editors, agents and registries).

```bash
fellow module:schema
```

### `fellow module:list`

Modules of this release and their lifecycle: installed version, status, tenants using them; --tenant shows activation for one tenant.

```bash
fellow module:list [--tenant <tenant>]
```

- `--tenant <value>` — Tenant slug or id.

### `fellow module:upgrade`

Upgrade a module with updatePolicy "manual" to the version of this release (runs its migrations).

```bash
fellow module:upgrade <id> [--dry-run]
```

- `--dry-run` — Show what would change.

### `fellow module:enable`

Re-enable a disabled module.

```bash
fellow module:enable <id>
```

### `fellow module:disable`

Disable a module for every tenant (data is kept; its routes answer 404).

```bash
fellow module:disable <id>
```

### `fellow module:activate`

Activate a module for a tenant, or for every one (no rebuild). Dependencies must be active and entitlements granted.

```bash
fellow module:activate <id> --tenant <tenant> | --all-tenants
```

- `--tenant <value>` — Tenant slug or id.
- `--all-tenants` — Every tenant of the registry: a module that arrived with a new release. The ones that have it, or have it suspended, stay as they are; one that it was deactivated for gets it again.

### `fellow module:deactivate`

Deactivate a module for a tenant. Data is kept; refused while active modules depend on it.

```bash
fellow module:deactivate <id> --tenant <tenant>
```

- `--tenant <value>` — Tenant slug or id.

### `fellow module:suspend`

Suspend (or --resume) a module for a tenant: users get 403 module.suspended.

```bash
fellow module:suspend <id> --tenant <tenant> [--resume]
```

- `--tenant <value>` — Tenant slug or id.
- `--resume` — Resume a suspended module.

### `fellow module:uninstall`

Mark a module uninstalled. Refused while any tenant uses it; needs `fellow approve module.uninstall <id>`. Tables are never dropped.

```bash
fellow module:uninstall <id>
```

### `fellow module:keygen`

Create an Ed25519 key pair to sign module packages.

```bash
fellow module:keygen [--name publisher] [--out .fellow/keys]
```

- `--name <value>` — Key name. Default: publisher.
- `--out <value>` — Directory. Default: .fellow/keys (not committed).

### `fellow module:pack`

Package a module (tgz with SHA-256 of every file and an optional Ed25519 signature). Validates it first.

```bash
fellow module:pack <id> [--sign .fellow/keys/publisher.key.pem] [--out dist/modules] [--previous <package.tgz>]
```

- `--sign <value>` — Private key (PEM) to sign the package.
- `--out <value>` — Output directory. Default: dist/modules.
- `--previous <value>` — Previous package to check the version bump against (default: the latest older one in --out).

### `fellow module:verify`

Verify a module package: safe paths, file hashes and signature against trusted keys.

```bash
fellow module:verify <package.tgz> [--key publisher.pub.pem] [--allow-unsigned]
```

- `--key <value>` — Additional trusted public key (PEM).
- `--allow-unsigned` — Accept packages without a signature.

### `fellow module:add`

Install a verified module package into modules/<id> (then `fellow migrate`). --upgrade replaces an older version.

```bash
fellow module:add <package.tgz> [--upgrade] [--key publisher.pub.pem] [--allow-unsigned]
```

- `--upgrade` — Replace an existing older version.
- `--key <value>` — Additional trusted public key (PEM).
- `--allow-unsigned` — Accept packages without a signature.

### `fellow entitlement:grant`

Grant an entitlement (contracted capability) to a tenant, optionally until a date.

```bash
fellow entitlement:grant <key> --tenant <tenant> [--expires 2027-12-31] [--source contract-123]
```

- `--tenant <value>` — Tenant slug or id.
- `--expires <value>` — Expiry date (ISO 8601).
- `--source <value>` — Where it comes from (contract, plan).

### `fellow entitlement:revoke`

Revoke an entitlement. Modules that require it stop serving the tenant (403 module.not_entitled).

```bash
fellow entitlement:revoke <key> --tenant <tenant>
```

- `--tenant <value>` — Tenant slug or id.

### `fellow entitlement:list`

List a tenant's entitlements.

```bash
fellow entitlement:list --tenant <tenant>
```

- `--tenant <value>` — Tenant slug or id.

## Operations, queues, workflows and backups

Background workers, PostgreSQL queues, durable workflows, cron schedules, error diagnostics and verified `pg_dump` backups. See `fellow docs operations`.

### `fellow work`

Run a worker: jobs, durable event deliveries, workflows, the cron scheduler, the daily data retention and overdue workflow recovery.

```bash
fellow work [--queue default,mail] [--concurrency 4] [--once] [--no-scheduler]
```

- `--queue <value>` — Comma-separated queues. Default: default.
- `--concurrency <value>` — Jobs run at the same time. Default: 4.
- `--once` — Process what is ready, then exit (cron jobs, tests, CI).
- `--no-scheduler` — Do not run cron schedules, the daily retention or the alerts of `operations` in this worker.

### `fellow queue:status`

Queue depth per queue (pending, ready, running, dead, oldest wait) and live workers.

```bash
fellow queue:status
```

### `fellow queue:list`

List jobs, newest first.

```bash
fellow queue:list [--status dead] [--name records.document.index] [--limit 50]
```

- `--status <value>` — One of pending, running, completed, dead, cancelled.
- `--name <value>` — Job name.
- `--limit <value>` — Maximum rows. Default: 50.

### `fellow queue:dispatch`

Queue a job now, with the payload its schema accepts.

```bash
fellow queue:dispatch <job> [--payload '{"documentId":"..."}'] [--tenant <tenant>]
```

- `--payload <value>` — Payload as JSON. Default: {}.
- `--tenant <value>` — Tenant slug or id the job works for. Without it, the job has no tenant.

### `fellow queue:retry`

Put a dead or cancelled job back in the queue, or every dead job with --dead.

```bash
fellow queue:retry <id> | --dead [--name <job>]
```

- `--dead` — Retry every dead job (optionally filtered by --name), except the ones declared `once` and the ones this code does not have: those only by id.
- `--name <value>` — Only jobs with this name (with --dead).

### `fellow queue:cancel`

Cancel a pending job.

```bash
fellow queue:cancel <id>
```

### `fellow workflow:list`

List durable workflows, newest first.

```bash
fellow workflow:list [--status waiting] [--name records.document.routing] [--tenant <uuid>] [--limit 50]
```

- `--status <value>` — One of running, sleeping, waiting, completed, failed, cancelled.
- `--name <value>` — Workflow name.
- `--tenant <value>` — Tenant id.
- `--limit <value>` — Maximum rows. Default: 50.

### `fellow workflow:show`

Show a workflow with its step history.

```bash
fellow workflow:show <id>
```

### `fellow workflow:signal`

Send a signal (e.g. an approval) to a workflow.

```bash
fellow workflow:signal <id> <signal> [--data '{"approved":true}']
```

- `--data <value>` — JSON payload.

### `fellow workflow:cancel`

Cancel a workflow; completed steps are compensated in reverse order.

```bash
fellow workflow:cancel <id>
```

### `fellow schedule:list`

List cron schedules declared by the modules with their next run (UTC).

```bash
fellow schedule:list
```

### `fellow schedule:run`

Queue the job of a schedule now, as its hour does: for each active tenant that has the module, or once without a tenant.

```bash
fellow schedule:run <name> [--tenant <tenant>]
```

- `--tenant <value>` — Only this tenant (slug or id).

### `fellow errors`

Unexpected errors grouped by fingerprint, with counts and the last request id.

```bash
fellow errors [--hours 168] [--limit 50]
```

- `--hours <value>` — Only groups seen in the last N hours. Default: 168.
- `--limit <value>` — Maximum groups. Default: 50.

### `fellow diagnose`

Explain a failure from a request id, error fingerprint, job id or workflow id: what happened, where, related code, likely causes, next steps.

```bash
fellow diagnose <request-id|fingerprint|job-id|workflow-id>
```

### `fellow ops:sheet`

Write the operations sheet: what runs, backup, alerts, cost, data that is deleted and isolation, declared in app.ts and seen in the database.

```bash
fellow ops:sheet [--language en|pt-BR] > operations.md
```

- `--language <value>` — Language of the text: en or pt-BR. Default: en. `--json` has the same data without text.

### `fellow ops:queries`

List active non-idle PostgreSQL queries in the current database.

```bash
fellow ops:queries [--min-ms 0] [--limit 20]
```

- `--min-ms <value>` — Only include queries running at least this many milliseconds. Default: 0.
- `--limit <value>` — Maximum rows to return (1-50). Default: 20.

### `fellow ops:cancel`

Cancel a single active PostgreSQL query in the current database via pg_cancel_backend.

```bash
fellow ops:cancel <pid>
```

### `fellow backup`

Back up the database with pg_dump (custom format) and write a manifest with its SHA-256. With --due, follow `operations.backup` of app.ts.

```bash
fellow backup [--out backups] [--due | --schema-only]
```

- `--out <value>` — Output directory. Default: backups.
- `--due` — Make a copy only if the last one is older than `every`, verify it, record it and delete the ones made with --due more than `keep` ago. For the server's cron.
- `--schema-only` — Schema without data (works with the application role).

### `fellow backup:verify`

Verify a backup: checksum against its manifest and a readable archive (pg_restore --list).

```bash
fellow backup:verify <file.dump>
```

### `fellow restore`

Restore a verified backup over the database (pg_restore --clean). Needs `fellow approve backup.restore <file>`.

```bash
fellow restore <file.dump>
```

## Module registries

Create, serve, trust, publish to and install from static or HTTPS module registries. See `fellow docs publishing`.

### `fellow registry:init`

Create an empty module registry in a directory (serve it with registry:serve or any static host).

```bash
fellow registry:init <dir> [--name company]
```

- `--name <value>` — Registry name shown in catalogs. Default: the directory name.

### `fellow registry:serve`

Serve a directory registry over HTTP, read-only, optionally behind a bearer token (FELLOW_REGISTRY_TOKEN).

```bash
fellow registry:serve <dir> [--port 4873] [--host 127.0.0.1]
```

- `--port <value>` — Port. Default: 4873.
- `--host <value>` — Interface. Default: 127.0.0.1 (put a TLS proxy in front for remote access).

### `fellow registry:trust`

Trust a publisher key from a registry (copies it to .fellow/trust). Interactive only: trust is a human decision.

```bash
fellow registry:trust <fingerprint> [--registry]
```

- `--registry <value>` — Registry name from fellow.json, a URL or a directory. Default: the first configured.

### `fellow module:publish`

Publish a signed module package to a directory registry. Needs `fellow approve module.publish <package.tgz>`.

```bash
fellow module:publish <package.tgz> [--registry] [--key publisher.pub.pem]
```

- `--registry <value>` — Registry name from fellow.json, a URL or a directory. Default: the first configured.
- `--key <value>` — Public key that signed the package, if not in .fellow/trust.

### `fellow module:install`

Install a module from a registry: picks the highest compatible version, checks integrity and signature, records fellow.lock.json.

```bash
fellow module:install <id>[@range] [--registry] [--upgrade]
```

- `--registry <value>` — Registry name from fellow.json, a URL or a directory. Default: the first configured.
- `--upgrade` — Replace an installed older version.

### `fellow module:yank`

Withdraw a published version from new installs (existing lockfiles still resolve it).

```bash
fellow module:yank <id>@<version> --reason "..." [--registry]
```

- `--registry <value>` — Registry name from fellow.json, a URL or a directory. Default: the first configured.
- `--reason <value>` — Why (shown to consumers).

### `fellow catalog`

Module catalog of a registry: description, latest compatible version, installed version, publisher.

```bash
fellow catalog [term] [--registry] [--all]
```

- `--registry <value>` — Registry name from fellow.json, a URL or a directory. Default: the first configured.
- `--all` — Include modules without a version compatible with this Fellow.

### `fellow module:outdated`

Installed registry modules with newer compatible versions available.

```bash
fellow module:outdated [--registry]
```

- `--registry <value>` — Registry name from fellow.json, a URL or a directory. Default: the first configured.

## Generators

Generators print a plan and write nothing with `--dry-run`. Re-running one is safe: identical files are `unchanged`; files that differ are a `conflict` (exit 1) unless `--force` is given.

### `fellow make:module`

Create a business module (manifest and public API).

```bash
fellow make:module <id> [--description "..."]
```

- `--description <value>` — What the module does (recorded in the manifest).
- `--dry-run` — Show the plan without writing files.
- `--force` — Overwrite files that differ from the generated content.

### `fellow make:entity`

Create an entity: schema plus a tenant-isolated migration.

```bash
fellow make:entity <module>.<entity> --fields title:string,notes:text? [--table <name>]
```

- `--fields <value>` — Comma-separated fields: name:type[?] (? makes it nullable). Types: string, text, int, number, bool, uuid, timestamp; strings and uuids (lists: text[] and uuid[]); json (a JSON object or array: jsonb).
- `--table <value>` — Table name instead of <module>_<English plural>, e.g. votacoes (the module prefix is added). Route paths and labels keep the English plural.
- `--dry-run` — Show the plan without writing files.
- `--force` — Overwrite files that differ from the generated content.

### `fellow make:resource`

Create a full vertical slice: entity, migration, service, create/list/get routes, permissions and tests. A module that does not exist yet is created too.

```bash
fellow make:resource <module>.<entity> --fields title:string,notes:text? [--table <name>] [--page] [--locale en|pt-BR|es]
```

- `--fields <value>` — Comma-separated fields: name:type[?] (? makes it nullable). Types: string, text, int, number, bool, uuid, timestamp; strings and uuids (lists: text[] and uuid[]); json (a JSON object or array: jsonb).
- `--table <value>` — Table name instead of <module>_<English plural>, e.g. votacoes (the module prefix is added). Route paths and labels keep the English plural.
- `--page` — Also create an index page (list + create form).
- `--locale <value>` — UI language for generated pages: en (default), pt-BR, or es.
- `--dry-run` — Show the plan without writing files.
- `--force` — Overwrite files that differ from the generated content.

### `fellow make:search`

Search an entity by its text fields: declares `search` in the entity and writes the column and index PostgreSQL keeps, the queries, the route and its test. "joao" finds "João", under row-level security.

```bash
fellow make:search <module>.<entity> [--fields title,summary] [--permission <module>.<...>]
```

- `--fields <value>` — Text fields to search by, the one people start typing first. Default: `search` of the entity. With other fields than before, writes a migration that changes the column.
- `--permission <value>` — A permission the module already declares in module.ts, instead of <module>.<entity>.read.
- `--dry-run` — Show the plan without writing files.
- `--force` — Overwrite files that differ from the generated content.

### `fellow make:route`

Create a route contract and its test: guarded by a permission (a new one named after the route, or an existing one with --permission), or public and rate limited by IP (--public).

```bash
fellow make:route <module>.<resource>.<action> [--method POST] [--path /api/...] [--permission <module>.<...>] [--public [--limit 30]]
```

- `--method <value>` — HTTP method. Default: GET.
- `--path <value>` — Route path. Default: /api/<module>/<resource>/<action>.
- `--permission <value>` — A permission the module already declares in module.ts, instead of adding one named after the route (e.g. --permission records.document.manage). module.ts is left unchanged.
- `--public` — No login: access 'public', tenant 'none', rate limited by client IP. No permission is added.
- `--limit <value>` — With --public: requests per minute allowed from one IP. Default: 30.
- `--dry-run` — Show the plan without writing files.
- `--force` — Overwrite files that differ from the generated content.

### `fellow make:migration`

Create a numbered SQL migration in a module (modules/<module>/migrations/NNNN_<name>.sql).

```bash
fellow make:migration <module> <name> [--global]
```

- `--global` — Add a reminder comment for shared/global tables (-- fellow:global) instead of tenant RLS.
- `--dry-run` — Show the plan without writing files.
- `--force` — Overwrite files that differ from the generated content.

### `fellow make:event`

Create a typed, versioned event.

```bash
fellow make:event <module>.<entity>.<fact>
```

- `--dry-run` — Show the plan without writing files.
- `--force` — Overwrite files that differ from the generated content.

### `fellow make:page`

Create a page: contract (Inertia protocol), page component (.vue or .tsx) and test.

```bash
fellow make:page <module>/<Path> [--path /custom/:param] [--component <module>/<Component>]
```

- `--path <value>` — Custom URL path (e.g. /p/:code). Default: inferred from <module>/<Path>.
- `--component <value>` — Reuse an existing page component (<module>/<Name>) without overwriting or duplicating it.
- `--dry-run` — Show the plan without writing files.
- `--force` — Overwrite files that differ from the generated content.

### `fellow make:policy`

Create a resource policy (per-record authorization) and its test.

```bash
fellow make:policy <module>.<entity> [--abilities view,update,delete]
```

- `--abilities <value>` — Comma-separated abilities. Default: view,update,delete.
- `--dry-run` — Show the plan without writing files.
- `--force` — Overwrite files that differ from the generated content.

### `fellow make:middleware`

Create a typed middleware.

```bash
fellow make:middleware <module>.<name>
```

- `--dry-run` — Show the plan without writing files.
- `--force` — Overwrite files that differ from the generated content.

### `fellow make:notification`

Create a notification with mail and in-app (database) channels.

```bash
fellow make:notification <module>.<entity>.<event>
```

- `--dry-run` — Show the plan without writing files.
- `--force` — Overwrite files that differ from the generated content.

### `fellow make:isolation`

Create a cross-tenant isolation test for a module: seeds data as tenant A (using a factory when present, or a custom seed for route-only modules) and calls every tenant-scoped route as tenant B.

```bash
fellow make:isolation <module> [--factory <name>]
```

- `--dry-run` — Show the plan without writing files.
- `--force` — Overwrite files that differ from the generated content.
- `--factory <value>` — Factory file in modules/<module>/factories (default: the first one, when present).

### `fellow make:contracts`

Create a contract test for a module: runs every route with drawn values and compares the answers with the contract. Accepted input never answers 5xx, the output matches, refused input answers 422, and who may not call gets 401 or 403.

```bash
fellow make:contracts <module>
```

- `--dry-run` — Show the plan without writing files.
- `--force` — Overwrite files that differ from the generated content.

### `fellow make:ci`

Create what a new project has to check each change: the workflow of GitHub Actions and the rules of `bun lint` that `fellow check` runs.

```bash
fellow make:ci
```

- `--dry-run` — Show the plan without writing files.
- `--force` — Overwrite files that differ from the generated content.

### `fellow make:service`

Create an application service and its test.

```bash
fellow make:service <module>.<name>
```

- `--dry-run` — Show the plan without writing files.
- `--force` — Overwrite files that differ from the generated content.

### `fellow make:test`

Create a test file wired to the test app.

```bash
fellow make:test <module>.<name>
```

- `--dry-run` — Show the plan without writing files.
- `--force` — Overwrite files that differ from the generated content.

### `fellow make:config`

Create a module's validated configuration (environment variables).

```bash
fellow make:config <module>
```

- `--dry-run` — Show the plan without writing files.
- `--force` — Overwrite files that differ from the generated content.

### `fellow make:factory`

Create a deterministic test-data factory for an entity (infers fields from the entity when --fields is omitted).

```bash
fellow make:factory <module>.<entity> [--fields title:string,done:bool]
```

- `--fields <value>` — Comma-separated fields: name:type[?] (? makes it nullable). Types: string, text, int, number, bool, uuid, timestamp; strings and uuids (lists: text[] and uuid[]); json (a JSON object or array: jsonb).
- `--dry-run` — Show the plan without writing files.
- `--force` — Overwrite files that differ from the generated content.

### `fellow make:auth`

Create authentication: the accounts module (passwords + sessions) or the oidc module (--oidc).

```bash
fellow make:auth [--oidc] [--locale en|pt-BR|es]
```

- `--oidc` — Generate the OIDC PKCE module (modules/oidc) instead of password accounts.
- `--locale <value>` — UI language for generated pages: en (default), pt-BR, or es.
- `--dry-run` — Show the plan without writing files.
- `--force` — Overwrite files that differ from the generated content.

### `fellow make:job`

Create a background job (runs in a worker, in the tenant context of whoever dispatched it).

```bash
fellow make:job <module>.<name> [--work delivery|collection|once] [--queue default]
```

- `--dry-run` — Show the plan without writing files.
- `--force` — Overwrite files that differ from the generated content.
- `--work <value>` — What the job is for, which decides its attempts, waits and timeout: `delivery` (e-mail, webhook, message), `collection` (reads an outside source) or `once` (expensive, or that must not happen twice). Default: 5 attempts, a few seconds apart.
- `--queue <value>` — Queue name. Default: default.

### `fellow make:workflow`

Create a durable workflow: steps that survive restarts, sleeps, signals and compensations.

```bash
fellow make:workflow <module>.<name>
```

- `--dry-run` — Show the plan without writing files.
- `--force` — Overwrite files that differ from the generated content.

### `fellow make:schedule`

Create a cron schedule that queues a job (once per active tenant by default, or once in all with --tenants none; deduplicated across instances).

```bash
fellow make:schedule <module>.<name> --job <module>.<job> [--cron '0 3 * * *'] [--tenants each|none]
```

- `--dry-run` — Show the plan without writing files.
- `--force` — Overwrite files that differ from the generated content.
- `--job <value>` — Job to queue: <module>.<job> (a file in modules/<module>/jobs).
- `--cron <value>` — Cron expression in UTC. Default: '0 3 * * *'.
- `--tenants <value>` — each: one job per active tenant, in its context (default). none: one job without tenant, for maintenance across the whole application.

### `fellow make:channel`

Create a real-time channel for Server-Sent Events (tenant-scoped, permission-checked).

```bash
fellow make:channel <module>.<resource> [--permission <module>.<resource>.read]
```

- `--dry-run` — Show the plan without writing files.
- `--force` — Overwrite files that differ from the generated content.
- `--permission <value>` — Permission needed to subscribe.

## Generator field types

`make:resource` also creates a factory; with `--page` it adds an index page (list, pagination, form) in Vue or React matching the project. Both `make:resource --page` and `make:auth` localize generated UI copy via `--locale en|pt-BR|es` (or detect it from `fellow.json` / `<html lang>`).

Fields: `name:type`, comma-separated; append `?` for nullable. `id`, `tenant_id`, `created_at` and `updated_at` are
added automatically.

| Type | Column | Schema | Form field (`--page`) |
|---|---|---|---|
| `string` | `text` | `z.string().min(1).max(255)`, trimmed on input | text input |
| `text` | `text` | `z.string()` | textarea |
| `int` / `number` | `integer` / `double precision` | `z.int32()` / `z.number()` | number input |
| `bool` | `boolean` | `z.boolean()` | checkbox |
| `uuid` | `uuid` | `z.uuid()` | text input |
| `timestamp` | `timestamptz` | `z.date()` (input: `z.coerce.date()`) | date and time |
| `strings` | `text[]` | `z.array(z.string().min(1).max(255))`, items trimmed on input | text input, comma-separated |
| `uuids` | `uuid[]` | `z.array(z.uuid())`, items trimmed on input | text input, comma-separated |
| `json` | `jsonb` | a JSON object or array: `z.union([z.record(z.string(), z.json()), z.array(z.json())])` | textarea with JSON |

`json` takes an object or an array, not a bare number or boolean: the database driver cannot bind those to a `jsonb`
parameter. There is no list of integers: by design in Bun 1.5.0 (oven-sh/bun#51179), Bun's PostgreSQL client returns
`integer[]` and `real[]` as typed arrays (`Int32Array` / `Float32Array`) on binary/prepared runs, which
`JSON.stringify` serializes as objects unless converted with `Array.from()` (`text[]` and `uuid[]` come back as
plain arrays). Keep such lists in `json` or a child table, or normalize with `Array.from()`.

Names come from the entity in English: `records.document` gives the table `records_documents`, the routes
`records.documents.create` and the path `/api/records/documents`. For an entity named in another language, where the
English plural reads wrong (`reunioes.votacao` → `reunioes_votacaos`), pass `--table votacoes` to `make:entity` or
`make:resource`: the table becomes `reunioes_votacoes` (the module prefix is added when missing; at most 63
characters). Later generators for that entity (`make:resource`, `make:factory`, `make:policy`) read the table from the
entity file, so it is given once. Route ids, paths and labels keep the English plural.
