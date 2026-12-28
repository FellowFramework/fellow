# Diagnostics

Every finding has a stable `id`, `severity`, `rule`, `file`, `line`, `message` and `suggestion`.
Errors fail `fellow check`; warnings fail it only with `--strict`, which `bun run check` of a new project has. A warning about code that
is right as it is [can be answered there](#a-warning-about-code-that-is-right).

| Id | Severity | Meaning |
|---|---|---|
| FW-LOAD-001 | error | A module file failed to import |
| FW-LOAD-002 | error | A file does not default-export the expected contract, or the contract of a route has no `id`, `path`, `method`, `handler` or `component`, or a part of its `input` is no schema |
| FW-MOD-001 | error | Module directory without `module.ts` |
| FW-MOD-002 | error | Manifest id differs from the directory name |
| FW-MOD-003 | error | Module is incompatible with the installed Fellow version |
| FW-MOD-004 | error | Dependency is not installed |
| FW-MOD-005 | error | Dependency version does not satisfy the declared range |
| FW-MOD-006 | error | Circular module dependency |
| FW-MOD-007 | error | Permission not prefixed with the module id |
| FW-MOD-008 | warning | Manifest without `name` or `description` |
| FW-MOD-009 | error | Retention policy targets a table the module does not create |
| FW-MOD-010 | warning | Event defined by the module but not declared in `events.publishes` |
| FW-MOD-011 | error | `events.publishes` lists an event the module does not define |
| FW-MOD-012 | error | `events.consumes` lists an event that no dependency defines |
| FW-MOD-013 | error | Navigation entry requires an unknown permission |
| FW-MOD-014 | error | Core module depends on a non-core module |
| FW-MOD-015 | error | Package version bump smaller than its contract changes require |
| FW-ARCH-001 | error | Import of another module's internals |
| FW-ARCH-002 | error | Use of another module without declaring the dependency |
| FW-ARCH-003 | error | Reference to a table owned by another module |
| FW-ARCH-004 | error | Vue or React page component imports server code (`@fellowframework/core`, `/nitro`, `/project`, `/testing`), directly or through a value import of an application file that does; use `@fellowframework/core/contracts` or `import type` |
| FW-ARCH-005 | warning | Two scripts, components, styles or JSON files of a folder that only upper and lower case tell apart (`score.ts` and `Score.tsx`): an import of one may load the other, or find none (*Preview*) |
| FW-ARCH-006 | warning | A `server.ts` or a configuration of Nitro (`nitro.config.ts`, `.nitrorc`) in the folder of the project: what it adds goes around sign-in, permissions, tenant and audit (*Preview*) |
| FW-ROUTE-001 | error | Route id not prefixed with the module id |
| FW-ROUTE-002 | error | Duplicate route id |
| FW-ROUTE-003 | error | Duplicate method and path |
| FW-ROUTE-004 | error | Route without output schema |
| FW-ROUTE-005 | error | POST/PUT/PATCH route without body schema |
| FW-ROUTE-006 | error | Path parameters without params schema |
| FW-ROUTE-007 | error | Route without server-side authorization |
| FW-ROUTE-008 | error | Route permission not declared in the manifest |
| FW-ROUTE-009 | error | Route without tenant declaration |
| FW-ROUTE-010 | error | Public route that requires a tenant |
| FW-ROUTE-011 | warning | Route runs SQL directly instead of calling a service |
| FW-ROUTE-012 | error | External signature route (`signature: 'external'`) must declare `access: 'public'` and `tenant: 'none'` |
| FW-ROUTE-013 | warning | Route, page or schedule without a tenant that reaches, through the functions it calls, a table under forced row-level security without opening one (*Preview*) |
| FW-ROUTE-014 | warning | In the test of contracts, a route answered with an error that its contract does not declare (*Preview*) |
| FW-ROUTE-015 | warning | Route that changes data, asks for a permission to read and never looks at who is calling (*Preview*) |
| FW-ROUTE-016 | warning | `output`, `props`, `body` or `query` that takes anything (`z.any()`, `z.unknown()`), so the contract says nothing (*Preview*) |
| FW-ROUTE-017 | warning | `apiKeyBearer()` without `permissionsOnly` in an application with routes that ask only for a login (`access: 'authenticated'`) or channels without a permission: a key enters them whatever permissions it has (*Preview*) |
| FW-ROUTE-018 | warning | In an application with `atomicAudit`, a route that changes data and records it outside the transaction of the change; or an `atomic` route that saves something inside `runAsTenant()`, which has a transaction of its own (*Preview*) |
| FW-ROUTE-019 | error | Address the router of the server does not take (`/api/records/:`, `:id` twice), so nothing would start |
| FW-ROUTE-020 | warning | Route with `tenant: 'required'` declares `tenant_id` or `tenantId` in `input.body`: take the tenant from `identity.tenantId` instead (*Preview*) |
| FW-ROUTE-021 | warning | Route JSON `output` exposes a credential field (`password`, `password_hash`, `passwd`, `passphrase`, `secret_hash`, `private_key`, `api_key_hash`, `token_hash`, `password_salt`) (*Preview*) |
| FW-DEPR-001 | warning | Use of a deprecated API |
| FW-RUNTIME-001 | warning | Lockfile of a Node package manager (`package-lock.json`, `npm-shrinkwrap.json`, `yarn.lock`, `pnpm-lock.yaml`) in a Bun-only application |
| FW-PAGE-001 | error | Page component file not found under `modules/<module>/pages/` |
| FW-PAGE-002 | error | Page without props schema |
| FW-PAGE-003 | warning | A page sets `ssr: true` and `app.ts` does not set `ssr`: every page is rendered on the server, not only that one |
| FW-PAGE-004 | warning | The component asks for a prop its page does not give, or gives with another type. Read by the compiler: a `.vue` component needs the content mapper (`fellow docs vue`) |
| FW-PAGE-005 | warning | A `.vue` file that Vue cannot compile, with the line and the reason: `fellow build` would stop there. Not with `--no-types` (*Preview*) |
| FW-ROLE-001 | error | Role not prefixed with the module id |
| FW-ROLE-002 | error | Role grants a permission declared neither by the module nor by its dependencies |
| FW-POLICY-001 | error | Policy name not prefixed with the module id |
| FW-NOTIF-001 | error | Notification name not prefixed with the module id |
| FW-CONFIG-001 | error | `defineConfig` module differs from the module directory |
| FW-CONFIG-002 | error | Configuration variable not prefixed with `<MODULE>_` |
| FW-EVENT-001 | error | Event without a valid version |
| FW-EVENT-002 | error | Event name not prefixed with the module id |
| FW-ENTITY-001 | error | Entity table not created by a migration of its module |
| FW-ENTITY-002 | warning | Entity field that nothing fills in: no column of that name in its table, and no query or object in the module that uses the name (*Preview*) |
| FW-ENTITY-003 | warning | `search` of an entity that the database does not keep: no `search_text` column in its table, one made from other fields or in another order, or without an index (*Preview*) |
| FW-SQL-001 | error | PostgreSQL refuses a query: missing table or column, wrong type, syntax, `on conflict` without a unique index (*Preview*) |
| FW-SQL-002 | warning | The row type of a query (`sql<Row>`) promises a column the query does not return, or a type other than the one that arrives (*Preview*) |
| FW-SQL-003 | warning | Index that row-level security leaves unused to filter: none of its operators is `LEAKPROOF` (*Preview*) |
| FW-SQL-004 | warning | `update` or `delete` without `where` (*Preview*) |
| FW-SQL-005 | warning | Text of the request glued into a query (*Preview*) |
| FW-SQL-006 | warning | A query for each item of a list, in a route or page that only reads (*Preview*) |
| FW-SQL-007 | warning | Column that receives a sum done with a value read before: of two requests at once, one is lost (*Preview*) |
| FW-SQL-008 | warning | A foreign key between two tables of a tenant without `tenant_id` in it: it may point to a row of another tenant (*Preview*) |
| FW-SQL-009 | warning | A view that reads with the rights of its owner, or a materialized view, over tables of a tenant (*Preview*) |
| FW-SQL-010 | warning | A constraint that PostgreSQL does not hold: `not enforced`, or `not valid` and never validated (*Preview*) |
| FW-SQL-011 | warning | A foreign key whose referencing columns are not covered by a valid non-partial index: deleting or updating a parent row scans the child table sequentially (*Preview*) |
| FW-MIG-001 | error | Migration file name is not `NNNN_description.sql` |
| FW-MIG-002 | error | Table not prefixed with the module id |
| FW-MIG-003 | error | Table with `tenant_id` without enabled and forced row-level security |
| FW-MIG-004 | warning | Statement that destroys data, or that takes the isolation of a table off; needs human approval to run |
| FW-MIG-005 | warning | Table without `tenant_id` (shared across tenants). Silence it by marking the table with `-- fellow:global <table>` in the migration |
| FW-MIG-006 | warning | `UPDATE` or `DELETE` on an RLS-enforced table in a migration without `set_config('app.tenant_id', ...)` (matches 0 rows under `FORCE ROW LEVEL SECURITY`) |
| FW-MIG-007 | warning | A migration with only comments: `fellow migrate` leaves it out until it has a statement (*Preview*) |
| FW-TEST-001 | warning | Route not referenced by any test |
| FW-CODE-001 | warning | Module file longer than 400 lines |
| FW-CODE-002 | error | Decorator in module code |
| FW-CODE-003 | error | Dependency-injection container imported (inversify, tsyringe, typedi, awilix, NestJS, reflect-metadata) |
| FW-CODE-004 | warning | Barrel file inside a module (only `public.ts` re-exports) |
| FW-CODE-005 | warning | Exported function that only forwards its arguments to another function |
| FW-CODE-006 | warning | Service not reached by any test, directly or through a tested route |
| FW-CODE-007 | warning | Password, key or token written to the log (*Preview*) |
| FW-CODE-008 | warning | The server opens an address that comes from the request (*Preview*) |
| FW-LINT-001 | warning | What `bun lint` says, in a project whose `bunfig.toml` has `[lint]`; `rule` is the rule of the linter (*Preview*) |
| FW-LINT-002 | warning | `bun lint` failed or read no file, so nothing is known (*Preview*) |
| FW-SECRET-001 | warning | Key, password or `.env` with values in the files of git, or in the application files before git is initialized (*Preview*) |
| FW-TEST-002 | error | A test failed |
| FW-TEST-003 | warning | `fellow make:contracts` wrote a test that needs fast-check, which is not installed (`bun add -d fast-check`) |
| FW-TEST-004 | warning | Module with routes and no test of its contracts, in a project where another module has one (*Preview*) |
| FW-GEN-001 | error | Generator would overwrite a file with different content |
| FW-GEN-002 | warning | Generator could not update a file on its own (the manifest, the entity), or left one as it is because somebody edited it; the message says what to do |
| FW-GEN-003 | error | `src/fellow.gen.ts` is out of date; run `fellow types` |
| FW-ENV-001..004 | error/warning | Environment not ready (tools, database, production guard, TypeScript, a `.fellow/` that cannot be written, a variable the tests need and nobody set) |
| FW-ENV-005 | error | A service became unavailable while tests ran (infrastructure failure) |
| FW-ENV-006 | error | The type checker exited with an error without reporting diagnostics, so types were not verified |
| FW-ENV-007 | error | Cannot bind a local server port (`EADDRINUSE`, `EACCES` on listen, or `EADDRNOTAVAIL` in `fellow dev` or `fellow registry:serve`; exit 3) |
| FW-ENV-009 | error | Bun is older than the minimum this release runs on (1.5.0): every command but `doctor`, `help` and `version` stops; exit 3 |
| FW-ENV-008 | error | Type intelligence is unavailable (`fellow inspect`, `fellow_types`): no `tsconfig.json`, TypeScript missing or older than 7.1, or the file is not in the project; exit 3 |
| FW-TASK-001 | error | Task plan is malformed or has empty fields |
| FW-TASK-002 | error | Task plan has an unresolved ambiguity |
| FW-TASK-003 | error | Requirement without acceptance criterion |
| FW-TASK-004 | error | Acceptance criterion without verifying tests |
| FW-TASK-005 | error/warning | Plan modifies or removes an element that did not exist when the task started (error), or adds one that already existed then (warning) |
| FW-TASK-006 | error | Plan references a module that neither exists nor is planned |
| FW-TASK-007 | warning | An acceptance criterion's `verifiedBy` names a file that `fellow test` does not run, so it can never prove the criterion |
| FW-APPROVAL-001 | error | High-risk action without a matching human approval (destructive migration, access, production deploy, entitlements, API keys, tenant export, module uninstall, backup restore, module publish) |
| FW-APPROVAL-002 | error | Approval attempted non-interactively |
| FW-APPROVAL-003 | warning | The code gives access that nobody approved; `fellow build` refuses it (*Preview*) |
| FW-DEPLOY-001 | error | `fellow deploy` with files that are not in the commit (*Preview*) |
| FW-DEPLOY-002 | error | The command of `operations.deploy.run` ended with an error (*Preview*) |
| FW-DOCS-001 | error | Documentation mentions a command that does not exist |
| FW-DOCS-002 | error | Documentation mentions an option a command does not have |
| FW-DOCS-003 | error | Documentation mentions an unknown diagnostic id |
| FW-DOCS-004 | error | Documentation imports a name the package does not export |
| FW-DOCS-005 | warning | Project documentation references a file that does not exist |
| FW-AGENT-001 | error | `.agents/rules/*.md` is missing YAML frontmatter, uses an invalid `trigger`, or has an unquoted `*` glob |
| FW-AGENT-002 | warning | Root instruction file (> 8 KB) or `.agents/` rule/skill (> 24 KB) exceeds recommended context budget |
| FW-AGENT-003 | error | Nested subdirectory inside `.agents/rules/` without `.agents/rules.json` (silently ignored by Antigravity) |
| FW-AGENT-004 | error | `.agents/skills/*/SKILL.md` is missing YAML frontmatter, `description`, or exceeds skill metadata limits |
| FW-AGENT-005 | error | `.agents/agents/*.md` is missing required frontmatter or declares an unknown/misspelled tool name |
| FW-AGENT-006 | error | `.agents/hooks.json` is invalid JSON, declares an unknown lifecycle event, or uses the wrong handler shape |
| FW-AGENT-007 | warning | `.claude/settings.json` runs `fellow hook` without going to the root of the project: in another folder it fails and nothing is guarded |
| FW-AUDIT-001 | error | Audit hash chain broken: entries were altered or removed outside the framework |
| FW-JOB-001 | error | Job, workflow, schedule or channel not named `<module>.<...>` |
| FW-JOB-002 | warning | Job or event waiting in the queue whose code is gone, or whose payload the contract now refuses (*Preview*) |
| FW-JOB-003 | warning | Workflow in progress at a version no file defines, or whose input the contract now refuses (*Preview*) |
| FW-DIAG-001 | error | `fellow diagnose` found nothing for the id given |
| FW-BACKUP-001 | error/warning | Backup or restore cannot run (role subject to RLS, missing tools, pg_dump/pg_restore failure, `DATABASE_DIRECT_URL` of another database or role, another restore running); as a warning, rows in tables of extensions that a restore left out |
| FW-BACKUP-002 | error/warning | Backup does not match its manifest checksum, has no manifest, or cannot be read; or a copy `fellow backup --due` recorded is no longer where it was left, an old one could not be deleted, or none was because a clock looks wrong |
| FW-OPS-001 | error | `operations` in `app.ts` cannot be followed, and the application does not start with it (*Preview*) |
| FW-OPS-002 | warning | `operations.alerts` is declared and nothing in the project configures notifications (*Preview*) |
| FW-OPS-003 | warning | `operations.backup` is declared and `.env.example` does not name `FELLOW_BACKUP_DATABASE_URL` (*Preview*) |
| FW-REG-001 | error | Module from a registry needs a dependency that is not installed (or not at a compatible version) |
| FW-REG-002 | error | Downloaded package does not match the integrity recorded in the registry index, or its manifest does not match the entry |
| FW-REG-003 | warning/error | Installed module is outdated, yanked or cannot be checked against its registry |
| FW-UPG-001 | error | A module does not support the installed Fellow version and cannot be upgraded automatically |
| FW-UPG-002 | warning | Files can be upgraded automatically (`fellow upgrade`) |
| FW-UPG-003 | warning | A `@fellowframework/*` range in `package.json` is newer than the CLI (or not comparable), so `fellow upgrade` leaves it unchanged; update `@fellowframework/cli` |
| FW-BUILD-001 | error | `fellow build` failed; for the client bundle the message lists each error as `file:line:column: reason` with the source line |
| FW-CLI-001 | error | Invalid command usage |
| FW-KEY-001 | warning | `fellow apikey:create` or `apikey:rotate` made a key, and nothing in the application calls `apiKeyBearer()`: every request with it gets 401 (*Preview*) |
| FW-KEY-002 | warning | A key was made for a module that is not active for the tenant (`moduleActivation`): its routes refuse the key until `fellow module:activate` (*Preview*) |
| FW-CLI-070 | error | Uncaught internal CLI error (exit 70 — a bug in Fellow itself) |
| FW-CLI-071 | error | The code of the application failed while a command ran it; `file` and `line` say where |
| FW-MCP-001 | error | An MCP tool call ran past `FELLOW_MCP_TIMEOUT_MS` or was cancelled, and was stopped |
| FW-STACK-001 | error | Multi-tenant isolation requires PostgreSQL 19 (forced row-level security) |
| FW-STACK-002 | error | Selected database-backed features (sessions, database notifications, jobs, workflows, schedules) require PostgreSQL 19 |
| FW-STACK-003 | error | Static deploy target (`static` / `cloudflare-static`) cannot run PostgreSQL, server routes or background workers |
| FW-STACK-004 | warning | Multi-instance deployment with an in-memory cache does not share rate limits and cached state across processes (use `cache: "postgres"`, or, without a database, `redis`: Redis, Valkey or KiviDB) |
| FW-STACK-005 | warning | Multi-instance deployment with local disk storage is not shared across instances (use S3/R2/MinIO) |
| FW-STACK-006 | info | React 19.3 pages run over Inertia v3 (`@fellowframework/react`); set `ssr: true` in `app.ts` to enable server-side rendering with `hydrateRoot` hydration |
| FW-STACK-007 | info | Astro server endpoints (`fellowEndpoint`) run `@fellowframework/core` and require a Bun server |
| FW-STACK-008 | warning | The answers of a stack have a key that is not an answer, such as `template` (the template comes from `kind`): it was not used |
| TS#### | error | Type checker error |

## How the static rules work

FW-ARCH-003 and the FW-MIG rules read SQL and source text; they do not execute it. Table ownership comes
from `create table` statements in migrations. They catch the common cases and can miss SQL built
dynamically, so row-level security remains the enforcement of last resort.

## How the system rules work

**Preview** until the release candidate (`fellow docs adr/0050-check-reads-the-whole-system`). FW-SQL-001 to 003, FW-SQL-008 to 011,
FW-ROUTE-013, FW-ENTITY-002, FW-ENTITY-003, FW-JOB-002 and FW-JOB-003 compare files with each other and with the database, in a
read-only session. Queries are prepared and planned, never run; the ones with a row type are asked for their columns with
`limit 0`. The only rows read are the jobs, events and workflows that wait.

They need three things: TypeScript 7.1 in the application, `DATABASE_URL`, and a database with the migrations applied. When
one is missing `fellow check` still passes, and says what it left out:

```text
No problems found.
Checked as a system: 12 entries without a tenant.
Not verified: FW-SQL-001, FW-SQL-002, FW-SQL-003, FW-SQL-008, FW-SQL-009, FW-SQL-010, FW-SQL-011, FW-ENTITY-002, FW-ENTITY-003, FW-JOB-002, FW-JOB-003, because DATABASE_URL is not set.
```

FW-SQL-008 still reads the text of the migrations then, so a reference that leaves the tenant is pointed out before it reaches any database. What a `do` block or a function creates is not in that text: only the database shows it, and so the rule stays in the list.

With `--json` the same is in `data.system`, with the counts and `notVerified`, which also names a route, job or listener
that `tsconfig.json` leaves out. In CI, start PostgreSQL and run `fellow migrate` before `fellow check`.

- **FW-SQL-001** reads the queries written with `sql` and the ones passed to `query()` as literal text. A text put together
  at run time is counted, not checked. If a value has type `any`, a refusal about types is counted as not verified,
  because it may be about the value.
- **FW-SQL-002** knows what the driver returns: `bigint` and `numeric` arrive as strings, `date` and `timestamptz` as a
  `Date`. Cast in SQL (`count(*)::int`) or fix the type. It does not compare nullability.
- **FW-ROUTE-013** follows calls by the names the compiler resolves, through services, jobs, workflows and listeners, until
  a query. Handing a function to `runAsTenant`, `runAsServedTenant`, `runWithEnvelope` or `runWithContext` opens the
  tenant for it, and so does handing it to a function of yours that does that. A table that a policy also opens to other
  readers (`… or published`) is not one that needs a tenant. Without a database, the migrations say which tables do.
- **FW-SQL-003, FW-SQL-008, FW-SQL-009 and FW-ENTITY-003** are explained in `fellow docs database`. `fellow fix --id FW-SQL-008` and `--id FW-SQL-009` write the migrations; the first one mends the reference in its own file when that migration did not run yet.
- **FW-SQL-010**: a constraint added with `not valid` holds for what is written from then on. `alter table … validate constraint …`, in a migration of its own, checks the rest.
- **FW-SQL-011**: PostgreSQL checks incoming foreign keys without row-level security and does not index referencing columns automatically. A valid non-partial `btree` index (or single-column `hash` index) whose leading key columns contain the foreign key columns avoids sequential scans on parent `DELETE`/`UPDATE`. `fellow fix --id FW-SQL-011` writes one migration per owning module.
- **FW-JOB-002 and FW-JOB-003** also run in `fellow migrate`, on the production database, before the new release starts.
- **FW-OPS-001 to 003** need neither the compiler nor the database. They load `app.ts` when it mentions `operations`, without
  running its `boot`. If it does not load here, the three are listed as not verified.

## Mistakes that compile

**Preview** until the release candidate (`fellow docs adr/0056-mistakes-that-compile`). These rules read the code through the compiler, as
the system rules do, and need no database. Each one follows a value or a call from where it starts, through the functions of the
application, so it says little.

- **FW-SQL-004**: a change of every row on purpose says it with `where true`.
- **FW-SQL-005** says it when text of the request reaches the text of `query()`. A parameter (`$1`), an enum, a number and a choice made
  by the code are not text of the request.
- **FW-SQL-006** looks at GET routes and pages. Ask once for all: `where id = any(${ids})`, or a join. A list written in the code, a loop that
  stops when it finds, and one that opens a tenant for each item are left alone.
- **FW-SQL-007**: write the sum in the query (`set quantity = quantity - ${n}`), or read the row with `for update` in the same transaction.
- **FW-CODE-007**: the logger hides fields with the name of a secret (`fellow docs tenancy`). `console` hides nothing.
- **FW-CODE-008**: use `safeFetch`, which refuses addresses that are not public and looks at each redirect.
- **FW-ROUTE-015** is silent when the code of the route looks at who is calling, also when it only signs what is written with it.
- **FW-ROUTE-014** needs a test with `app.checkContracts()` and `fellow check --tests`.
- **FW-SECRET-001** reads what git has or would add (or, before git is initialized, `app.ts`, root JSON files, `modules/`, `src/`, `infra/`, and `scripts/`). It knows the keys of the common providers, private keys, addresses with a password, and
  random values given to a name of a secret. It never prints the value. Values made up for an example are left alone, and so is a `.env.dist`
  that only names the variables. In tests and in `public/` it says only what has the format of a known key. In an `.env` that git has, a value that
  a generator wrote counts under any name but those of what is public (`…_PUBLIC_KEY`, `…_ID`), and so does the password of a database in the same machine.
- **FW-LINT-001** comes from `bun lint`, which runs only when the project asks with `[lint]` in `bunfig.toml`. `fellow make:ci` writes the
  section of a new project: the rules about what goes wrong when the code runs, such as a forgotten `await`, and none about style.

## A warning about code that is right

Answer it where the code is, on the line or in the comment right above it, with the reason:

```ts
// fellow:allow FW-SQL-006 a request has at most five attachments
for (const { id } of attachments) files.push(await fileOf(id))
```

The comment may be above the line, the statement or the loop. Its reason may go on in the next lines, and one comment may answer two rules
(`fellow:allow FW-CODE-007, FW-CODE-008 …`). Leave no empty line between the comment and the code.

The warning leaves the findings, also with `--strict`. The answer is listed by `fellow check` (`data.allowed` with `--json`) and in the Evidence
Report of the task that wrote it, for whoever reviews. Without a reason it answers nothing. For a warning about a whole file the comment
may be anywhere in it. In SQL it begins with `--`, and may be added to a migration that already ran: `fellow migrate` does not count it as a change.

It answers warnings about code: FW-ARCH, FW-CODE, FW-ENTITY, FW-MIG, FW-MOD, FW-ROUTE, FW-SECRET, FW-SQL and FW-TEST. An error is not answered, and neither is what
waits for the environment. A migration that destroys data (FW-MIG-004) is answered by who approves it, with `fellow approve migration.destructive <file>`. The linter has comments of its own: `// eslint-disable-next-line <rule> -- <reason>`.
