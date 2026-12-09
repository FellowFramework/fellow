# CLI

Every command accepts `--json`, `--pretty` and `--cwd <dir>`. With `--json` the output is one compact JSON line (saving ~45% of context tokens for agents and pipelines; add `--pretty` for indented output):

```json
{ "ok": true, "command": "check", "exitCode": 0, "data": {}, "diagnostics": [] }
```

stdout then holds that object and nothing else: logs the application writes while the command runs (a job's
`log.info` during `fellow work --once --json`, for example) go to stderr as JSON lines. `fellow mcp` does the same,
since stdout carries the MCP protocol.

## Exit codes

| Code | Meaning |
|---|---|
| 0 | Success |
| 1 | Problems found: diagnostics, failing tests, generator conflicts |
| 2 | Invalid usage |
| 3 | Environment not ready: variables, database, missing tools |
| 70 | Internal error (a bug in Fellow) |

## Commands

| Command | Purpose |
|---|---|
| `fellow help [command]` | List commands, arguments and options (machine-readable with `--json`) |
| `fellow stack [--answers <json>] [--kind ...] [--assistants ...] [--defaults] [--write <file>]` | Interactive or `--json` Stack Advisor: plan a new stack or evolve an existing project (see ADR 0022) |
| `fellow new <name> [--template web\|saas\|astro\|api\|module] [--frontend vue\|react] [--stack <file-or-json>] [--assistants ...] [--locale en\|pt-BR\|es] [--module]` | Create an application from a template or a Stack Advisor blueprint (`--template vue`/`react` also work as shorthands; see `fellow docs getting-started`) |
| `fellow dev` / `fellow dev:status [--errors] [--limit]` / `fellow build [--profile production\|compiled] [--target] [--preset bun\|static] [--sourcemap none\|external\|linked]` | Development server, live dev server telemetry/errors, and production builds into `.output/` (source maps off by default; see `fellow docs deployment`) |
| `fellow types` | Generate `src/fellow.gen.ts`: typed route table, `api` client and lazy `pages` map (Vue or React) |
| `fellow check [--tests [--affected]] [--strict] [--no-types]` | Architecture Validator, native `bun check` (or `tsc --noEmit --runExternalCode` when `tsconfig.json` uses TS 7.1 `contentMappers`, with `tsc` fallback) and optionally tests |
| `fellow schema [--table <name>]` | Read-only PostgreSQL catalog introspection: tables, columns, indexes, foreign keys and row-level security policies |
| `fellow test [files] [--affected] [--failed] [--task <id>] [--module <id>]` | Run tests with a structured report (code, environment, infrastructure) |
| `fellow doctor` | Diagnose runtime, stack, configuration (framework variables and each module's `config.ts`), database (when used), services, tenant isolation and migrations |
| `fellow migrate [--dry-run] [--allow-destructive]` | Apply migrations |
| `fellow migrate:status` | State of every migration |
| `fellow intel [--module <id>] [--write]` | Project Intelligence map (active stack, modules, routes, schemas, permissions, tables, tests); `--module` limits it to one module |
| `fellow openapi` | OpenAPI 3.2.1 document from the route contracts |
| `fellow knowledge [--source docs\|contracts]` | What the application says about itself (`docs/` and the contracts) as Markdown sections; see `fellow docs knowledge` |
| `fellow context <terms> [--pack] [--budget n]` | Multilingual (11 languages) ranked context; `--pack` returns excerpts with 1-hop AST import expansion and origin within a token budget |
| `fellow docs:check [paths...] [--framework]` | Detect outdated documentation (Markdown, text or HTML files) |
| `fellow fix [--dry-run] [--id]` | Mechanical fixes for diagnostics |
| `fellow task:new` / `task:check` / `task:evidence` / `task:list` | Task Planner and Evidence Report (see `fellow docs agents`); `task:new "<request>" --module <id> [--file <path>] --test "<test>"` writes a complete plan for a small change |
| `fellow approve <action> <target>` / `fellow approvals` | Human approvals (interactive only) |
| `fellow skills [name]` / `fellow skills:install` | Official agent skills |
| `fellow agent:setup [--dry-run] [--force] [--no-hooks] [--no-skills] [--claude]` | Generate the layered `.agents/` (and native `.claude/`) architecture: scoped rules, skills, custom subagents and hooks |
| `fellow agent:check [--strict]` | Validate `.agents/` and `.claude/` rules, skills, subagent tool allowlists, hooks schemas and docs drift (`FW-AGENT-001`..`FW-AGENT-006`) |
| `fellow hook <pre-tool\|stop\|session-start> [--format auto\|antigravity\|claude]` | Execute deterministic AI-agent lifecycle hooks for Antigravity and Claude Code (stdin JSON -> stdout decision JSON; never exposed over MCP) |
| `fellow mcp` | MCP server (stdio) |
| `fellow docs [topic]` | Documentation and decisions (`adr/...`) of the installed version |
| `fellow module:validate <id>` / `fellow module:graph` | Validate one module / dependency graph |
| `fellow module:schema` | JSON Schema of the module manifest |
| `fellow module:list [--tenant]` | Lifecycle of every module (installed version, status, tenants) |
| `fellow module:upgrade <id> [--dry-run]` | Upgrade a module with `updatePolicy: 'manual'` |
| `fellow module:enable <id>` / `module:disable <id>` | Enable or disable a module for every tenant |
| `fellow module:activate <id> --tenant` / `module:deactivate <id> --tenant` | Per-tenant activation (no rebuild) |
| `fellow module:suspend <id> --tenant [--resume]` | Suspend a module for a tenant |
| `fellow module:uninstall <id>` | Mark uninstalled (needs `fellow approve module.uninstall <id>`) |
| `fellow entitlement:grant <key> --tenant [--expires] [--source]` / `entitlement:revoke` / `entitlement:list` | Entitlements |
| `fellow module:keygen` / `module:pack <id> [--sign] [--previous]` / `module:verify <tgz>` / `module:add <tgz> [--upgrade]` | Signed packages with integrity and contract versioning |
| `fellow token --tenant <uuid> [--permission a.b.c] [--role r]` | Development access token (disabled in production); `--permission` and `--role` take a comma-separated list and may be repeated |
| `fellow tenant:create <slug> --name` / `tenant:list` / `tenant:suspend` / `tenant:activate` | Tenant registry (see `fellow docs tenancy`) |
| `fellow tenant:limits <tenant> [--set q=n] [--unset q]` | Per-tenant quota limits |
| `fellow tenant:export <tenant> [--out]` | NDJSON export with manifest; needs `fellow approve tenant.cross <tenant-id>` |
| `fellow flag:set <flag> (--on\|--off\|--clear) [--tenant] [--rollout]` / `flag:list` | Feature flags |
| `fellow audit <tenant> [--action] [--actor] [--limit] [--verify]` | Audit log; `--verify` checks the hash chain |
| `fellow retention:run [--dry-run] [--tenant <id\|slug>]` | Apply module retention policies per tenant (or selected `--tenant` ids/slugs) now, and prune finished jobs, workflows, events and expired sessions (`fellow work` already does it daily) |
| `fellow work [--queue] [--concurrency] [--once] [--no-scheduler]` | Worker: jobs, durable event deliveries, workflows, cron schedules and the daily retention (see `fellow docs operations`) |
| `fellow queue:status` / `queue:list [--status] [--name]` | Queue depth, live workers, jobs |
| `fellow queue:retry <id>` / `queue:retry --dead [--name]` / `queue:cancel <id>` | Retry dead jobs, cancel pending ones |
| `fellow workflow:list [--status] [--name] [--tenant]` / `workflow:show <id>` | Durable workflows and their step history |
| `fellow workflow:signal <id> <signal> [--data]` / `workflow:cancel <id>` | Signal or cancel (with compensation) a workflow |
| `fellow schedule:list` | Cron schedules and their next run |
| `fellow errors [--hours] [--limit]` | Unexpected errors grouped by fingerprint |
| `fellow diagnose <id>` | Explain a request id, error fingerprint, job or workflow: findings, code, causes, next steps |
| `fellow backup [--out] [--schema-only]` / `backup:verify <file>` | pg_dump backup with SHA-256 manifest / integrity check |
| `fellow restore <file>` | Restore a backup (needs `fellow approve backup.restore <file>`) |
| `fellow registry:init <dir> [--name]` / `registry:serve <dir> [--port] [--host]` | Create a static module registry / serve it read-only over HTTP (see `fellow docs publishing`) |
| `fellow registry:trust <fingerprint> [--registry]` | Trust a publisher key (interactive only) |
| `fellow module:publish <tgz> [--registry] [--key]` | Publish a signed package (needs `fellow approve module.publish <tgz>`) |
| `fellow module:install <id>[@range] [--registry] [--upgrade]` | Install from a registry: compatibility, dependencies, integrity, trusted signature, lockfile |
| `fellow module:yank <id>@<version> --reason` / `module:outdated` | Withdraw a published version / installed modules with newer or yanked versions |
| `fellow catalog [term] [--all] [--registry]` | Modules available in the configured registries |
| `fellow upgrade:check` / `upgrade [--dry-run]` | Compatibility with the installed Fellow version / apply the automatic changes (see `fellow docs upgrading`) |

## Generators

Generators print a plan and write nothing with `--dry-run`. Re-running one is safe: identical files are
`unchanged`; files that differ are a `conflict` (exit 1) unless `--force` is given.

| Command | Creates |
|---|---|
| `fellow make:module <id> [--description]` | Manifest and `public.ts` |
| `fellow make:entity <module>.<entity> --fields ... [--table <name>]` | Entity schema and tenant-isolated migration; `--table` names the table (module prefix added) |
| `fellow make:resource <module>.<entity> --fields ... [--table <name>] [--page] [--locale en\|pt-BR\|es]` | Entity, migration, service, create/list/get routes, permissions, tests |
| `fellow make:route <module>.<resource>.<action> [--method] [--path] [--permission <id>] [--public [--limit 30]]` | Route, permission and test; `--permission`: guarded by a permission the module already declares, `module.ts` unchanged; `--public`: no login, no tenant, rate limited per IP, no permission |
| `fellow make:migration <module> <name> [--global]` | Numbered SQL migration (`modules/<module>/migrations/NNNN_<name>.sql`); also accepts `<module>.<name>` |
| `fellow make:event <module>.<entity>.<fact>` | Versioned event |
| `fellow make:page <module>/<Path> [--path /custom/:param] [--component <module>/<Component>]` | Page contract, Vue (`.vue`) or React (`.tsx`) component and test; `--path` sets a custom URL (inferring param schemas) and `--component` reuses an existing component without overwriting it |
| `fellow make:policy <module>.<entity>` | Per-record policy and test |
| `fellow make:middleware <module>.<name>` | Typed middleware |
| `fellow make:notification <module>.<entity>.<event>` | Notification with mail and in-app channels |
| `fellow make:isolation <module> [--factory]` | Cross-tenant isolation test seeded by a factory of the module |
| `fellow make:service <module>.<name>` | Application service and test |
| `fellow make:test <module>.<name>` | Test wired to the test app |
| `fellow make:config <module>` | Validated module configuration |
| `fellow make:factory <module>.<entity> [--fields ...]` | Deterministic test-data factory (infers fields from `entities/<entity>.ts` when `--fields` is omitted) |
| `fellow make:auth [--oidc] [--locale en\|pt-BR\|es]` | `accounts` module (users, memberships, sign-in/out, login page, tests) or `--oidc` (`oidc` module with PKCE login, callback and userinfo) |
| `fellow make:job <module>.<name> [--queue]` | Background job |
| `fellow make:workflow <module>.<name>` | Durable workflow with a step, a compensation and a signal |
| `fellow make:schedule <module>.<name> --job <module>.<job> [--cron] [--tenants each\|none]` | Cron schedule that queues a job per active tenant, or once without a tenant (`none`); refuses a missing job or one whose payload rejects `{}` |
| `fellow make:channel <module>.<resource> [--permission]` | Real-time channel (Server-Sent Events) |

`make:resource` also creates a factory; with `--page` it adds an index page (list, pagination, form) in Vue or React matching the project. Both `make:resource --page` and `make:auth` localize generated UI copy via `--locale en|pt-BR|es` (or detect it from `fellow.json` / `<html lang>`).

Fields: `name:type`, comma-separated; append `?` for nullable. `id`, `tenant_id`, `created_at` and `updated_at` are
added automatically.

| Type | Column | Schema | Form field (`--page`) |
|---|---|---|---|
| `string` | `text` | `z.string().min(1).max(255)` | text input |
| `text` | `text` | `z.string()` | textarea |
| `int` / `number` | `integer` / `double precision` | `z.int()` / `z.number()` | number input |
| `bool` | `boolean` | `z.boolean()` | checkbox |
| `uuid` | `uuid` | `z.uuid()` | text input |
| `timestamp` | `timestamptz` | `z.date()` (input: `z.coerce.date()`) | date and time |
| `strings` | `text[]` | `z.array(z.string().min(1).max(255))`, items trimmed on input | text input, comma-separated |
| `uuids` | `uuid[]` | `z.array(z.uuid())`, items trimmed on input | text input, comma-separated |
| `json` | `jsonb` | a JSON object or array: `z.union([z.record(z.string(), z.json()), z.array(z.json())])` | textarea with JSON |

`json` takes an object or an array, not a bare number or boolean: the database driver cannot bind those to a `jsonb`
parameter. There is no list of integers: on Bun 1.4.5, from the second run of the same query on, Bun's PostgreSQL client
reads an empty `integer[]` back as an object instead of `[]`, which the schema would reject (`text[]` and `uuid[]`
come back as lists). Keep such lists in `json` or a child table.

Names come from the entity in English: `records.document` gives the table `records_documents`, the routes
`records.documents.create` and the path `/api/records/documents`. For an entity named in another language, where the
English plural reads wrong (`reunioes.votacao` → `reunioes_votacaos`), pass `--table votacoes` to `make:entity` or
`make:resource`: the table becomes `reunioes_votacoes` (the module prefix is added when missing; at most 63
characters). Later generators for that entity (`make:resource`, `make:factory`, `make:policy`) read the table from the
entity file, so it is given once. Route ids, paths and labels keep the English plural.
