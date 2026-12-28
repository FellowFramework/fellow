# Changelog

All notable changes to Fellow Framework are recorded here. Each version's section becomes the notes of its GitHub
release, created by the `release` workflow when the version reaches `main`.

## 1.0.0-beta.22 (2026-12-28)

`fellow fix --id FW-SQL-011` writes covering foreign key index migrations per owning module.

### Added

- **`fellow fix --id FW-SQL-011`** (*Preview*): generates one `NNNN_foreign_key_indexes.sql` migration per owning module with `create index if not exists` for every unindexed foreign key reported against the database, keeping index names within PostgreSQL's 63-byte identifier limit with a deterministic short hash when needed.

## 1.0.0-beta.21 (2026-12-28)

Unindexed foreign keys are flagged before parent deletes trigger sequential scans, AI tool approvals can bind to live
witness state against TOCTOU races, and the read-only query guard uses the shared PostgreSQL lexical scanner.

### Added

- **FW-SQL-011** (*Preview*, warning): a foreign key whose referencing columns are not covered by a valid non-partial `btree` index (or single-column `hash` index), risking sequential scans (and cascades/nulling) when deleting or updating a referenced parent row. Answer intentional small-table exceptions with `-- fellow:allow FW-SQL-011 <reason>`.
- **`witness` and `approvedDigests` in `@fellowframework/core/ai`** (*Preview*): `AiTool.witness(input, ctx)` captures a canonical SHA-256 `stateDigest` bound into `pendingApproval.digest` before human approval. Tools declaring `witness` require `approvedDigests: [pending.digest]` or `onApproval`, and reject state drift with `409 ai.approval_state_changed` immediately before execution. `execute()` receives `ctx.stateDigest`, and audit entries record it.

### Changed

- **`assertReadOnlyQuery()` in `fellow db:explain` and `fellow db:query`** now reuses the shared PostgreSQL lexical scanner (`pieceAt`, `sqlWords`, `mainStatement`, `isSingleStatement` exported from `@fellowframework/core/project`), properly handling nested block comments, unclosed comments, `E'...'` escaped strings, dollar-quoted literals and quoted identifiers.

## 1.0.0-beta.20 (2026-12-27)

Secrets are scanned before git is initialized, and route contracts warn when a tenant comes from the request body or a
credential leaves in the response.

### Added

- **FW-ROUTE-020** (*Preview*, warning): a route with `tenant: 'required'` that declares `tenant_id` or `tenantId` in `input.body`. Take the tenant from `identity.tenantId`, or explain why with `// fellow:allow FW-ROUTE-020 <reason>`.
- **FW-ROUTE-021** (*Preview*, warning): a JSON route `output` schema that exposes a credential field (`password`, `password_hash`, `passwd`, `passphrase`, `secret_hash`, `private_key`, `api_key_hash`, `token_hash`, `password_salt`), including inside nested objects and arrays.

### Fixed

- **FW-SECRET-001 returned nothing before `git init`.** The non-git fallback passed nested braces to `Bun.Glob`, which returned an empty list. It now scans `app.ts`, root JSON files, `modules/`, `src/`, `infra/`, and `scripts/` with separate globs.

## 1.0.0-beta.19 (2026-12-26)

A reference to another tenant is found while it is still one line of a migration.

### Changed

- **FW-SQL-008 reads the text of the migrations too** (*Preview*): a foreign key that may point to a row of another tenant is pointed out before the migration runs, and without a database. It needed a database with the migration applied.
- **`fellow fix --id FW-SQL-008` mends the reference in its own file** when that migration did not run yet, with the unique key that it needs. For one that ran, it writes new migrations, as before.
- **`fellow make:migration` says how a reference to a table of a tenant is written.**

### Fixed

- **The rules that Fellow writes for Claude Code did not say it.** Those of the other agents taught how to write a reference that stays in the tenant, a view that respects row-level security, and what PostgreSQL 19 has; now the three are in both.

## 1.0.0-beta.18 (2026-12-26)

Tests run as what ships, and the compiler makes the edits that an agent made one by one
([ADR 0065](packages/core/docs/adr/0065-tests-run-compiled-and-the-compiler-edits.md)).

### Added

- **`fellow test --aot` and `fellow check --tests --aot`** (*Preview*): the tests and the code they import are compiled to machine code, as `fellow build` does. The workflow of a new project runs them so.
- **`fellow rename <file> <name> <new-name>`** (*Preview*): every use changes, in `.vue` files too, and nothing is written when a type breaks. Agents have it in `fellow_fix`, and `aot` in `fellow_test` and `fellow_check`.
- **`fellow fix` writes a missing import** when only one place exports the name. `fellow check` says so beside the error.
- **A new project waits one day for a version of a package,** and its workflow has a job with `bun audit`.

### Changed

- **A new project has three stricter options of TypeScript,** and so does the framework: `erasableSyntaxOnly`, `noFallthroughCasesInSwitch`, `noImplicitOverride`.
- **Signatures and CSRF tokens are compared by the native `timingSafeEqual`.**

### Fixed

- **An error of production says the file and the line of the project,** in the log, `fellow errors` and `fellow diagnose`, and not a line of the build. The executable compiled ahead of time recorded no place at all, and with `--profile production` each build began a new group for the same error. The build writes `server/stack-maps.json` for it, with positions and no source code.
- **A `git` that a signal stopped was taken for one that ended without an exit code.** It is a failure.

## 1.0.0-beta.17 (2026-12-26)

One trip to the database for each query, and nothing that answers beside the framework
([ADR 0064](packages/core/docs/adr/0064-one-trip-to-the-database-and-one-door-to-the-server.md)).

### Changed

- **A query of a tenant crosses the network once, and not four times.** With one millisecond of delay each way it went from 9.7 to 2.5 ms, and 40 at once from 1,040 to 4,140 per second. With the database on the same machine, a listing with login and row-level security answers 47% more requests per second. Row-level security and the errors are the same.
- **What is not public goes out with `Cache-Control: private, no-cache`** when the route says nothing, and so does what a public route answers to somebody signed in.
- **The build writes each script and style in br, gzip and zstd too,** and the server sends the one the browser takes. The largest script of the reference application goes from 234 to 69 kB, and the build takes the same time.
- **`cache.remember()` computes once** for the requests of one process that miss the same key at the same time. A value deleted while it was being computed is not kept.

### Added

- **FW-ARCH-006** (warning, *Preview*): a `server.ts` or a configuration of Nitro in the folder of the project. A change in the configuration waits for a person, as other changes of access do.

### Fixed

- **A `server.ts` in the folder of the project answered every URL without a route,** without sign-in, tenant, limits or audit. Nitro no longer looks for it.
- **`HEAD` left the stream of a `GET` open,** with its subscriptions and timers, after the client had its answer.
- **A query that waited for a connection longer than its time limit still ran afterwards.** An `insert` whose request had already answered `db.timeout` was written, and one more try wrote it twice. Now it is not sent.

## 1.0.0-beta.16 (2026-12-26)

PostgreSQL 19 is the minimum, and what row-level security does not protect is pointed out and mended
([ADR 0063](packages/core/docs/adr/0063-postgresql-19-and-newer.md)). What is new here is *Preview*.

### Changed

- **PostgreSQL 19 or newer is needed.** On an older one `fellow migrate`, `fellow work` and `fellow doctor` stop with exit code 3 before they change anything, and `/__fellow/ready` fails. Read the notes in `fellow docs upgrading`.
- **A migration that takes the isolation of a table off waits for a person** (FW-MIG-004), like one that destroys data, unless it puts it back before it ends. `merge … then delete` waits too.
- **A migration does not stop the application while it waits for a table in use:** it waits 5 seconds, lets the others pass, and tries again, up to 12 times.
- **New entities have `uuidv7()` ids,** whose index is 25% smaller in 3 million rows.

### Added

- **FW-SQL-008** (warning): a foreign key between two tables of a tenant that may point to a row of another one. PostgreSQL looks it up without row-level security, and with `on delete cascade` one tenant deletes rows of another. **`fellow fix --id FW-SQL-008`** writes the migrations, which also check the rows already there.
- **FW-SQL-009** (warning): a view that reads with the rights of its owner, or a materialized view, over tables of a tenant. `fellow fix --id FW-SQL-009` mends the first kind.
- **FW-SQL-010** (warning): a constraint that PostgreSQL does not hold (`not enforced`, or `not valid` and never validated).
- **The checker reads `returning old.…, new.…`** and compares it with the row type of the query.
- **What PostgreSQL 19 does for you,** in `fellow docs database` and in the rules that agents read: the value before and after a write, `on conflict do select`, periods that do not overlap.

### Fixed

- **`fellow doctor` said that a table was isolated when a second policy opened it** (`using (true)`). PostgreSQL adds the policies up with `or`. Now it fails, and a migration that writes such a policy waits for a person.
- **The error of a migration says which row points to nothing.** It said only the name of the constraint.
- **The description of a backup (`….json`) could be read by other users of the server.** It has the names of the tables and how many rows they have, and no data.
- **A worker that starts before `fellow migrate` ends** says that it waits, and no longer repeats an error.

## 1.0.0-beta.15 (2026-12-26)

What applications in production had solved by hand, and what went wrong in them without a word
([ADR 0062](packages/core/docs/adr/0062-what-applications-did-by-hand.md)). Everything new here is *Preview*.

### Added

- **`fellow check` compiles the Vue components** (FW-PAGE-005, warning), with the compiler of the build: a tag left open, a `v-else` on its own, a prop declared twice. It says the line. Before, some of these passed the check and stopped the build.
- **`defineProps<Props>()` takes a type of another file:** of the application, of a module or of a package (`InertiaLinkProps`). `fellow dev` follows the file of the type.
- **`lock(key)`:** one transaction of the tenant at a time, for the next number of a series or the last seat of a room. It ends with the transaction. Outside one, it is refused.
- **`fellow queue:dispatch <job>`** queues a job from the terminal, with the payload its schema accepts. **`fellow schedule:run <name>`** runs a schedule now, for each tenant that has the module, never twice in the same minute. The function is
  `runSchedule()`.
- **`fellow module:activate <id> --all-tenants`,** for a module that everybody gets. Where a person suspended it, it stays suspended.
- **`fellow task:new … --new-module <id>`,** for a small change that makes a module.
- **`setResponseHeader(name, value)`:** the `cache-control` or the `content-security-policy` of one route, in the place of the one that Fellow sends. If the route fails, or answers with a failure, that goes out without it.
- **`contentId` in the attachment of a mail** puts the image inside the message. **`body` in `openaiCompatibleProvider()`** sends the other fields a provider takes, such as `max_completion_tokens` and `response_format`.
- **FW-ARCH-005** (warning): two files of a folder that only upper and lower case tell apart, such as `score.ts` and `Score.tsx`. An import of one may load the other, or find none.
- **FW-MIG-007** (warning): a migration with only comments.

### Changed

- **The log of the MCP server has also the calls it refused,** with the reason: a wrong argument, an option that is not allowed, a tool that does not exist. Secrets are hidden, as in the other logs.
- **`fellow check --tests` and `fellow test` end with 3, and not with 1, when the tests could not start because a variable is not set.** They say which one (FW-ENV-002). It happened in a new API whose database was not there yet.
- **`fellow migrate` leaves out a migration with only comments, and says so.** It recorded it as applied, and nobody could write it afterwards. One that an earlier version recorded stays as it was: delete it, and write another.

### Fixed

- **A Vue component with an ordinary `<script>`** (Options API or `defineComponent`) **came out empty in the build and on the server.** It appeared in `fellow dev`, so nobody saw it before the application was published. It was so in every version.
- **Some errors in the template of a component without `<script setup>` were ignored,** such as a `v-else` on its own or a `v-for` without a name. Now they stop the build, as they did in the others.
- **The build says in which line of the file a template or a style is wrong.** Of a component without `<script setup>` it said only the file, and in a style it counted from the `<style>`.
- **`ssr: true` on a page, with no `ssr` in `app.ts`, ended the build with an internal error.**
- **`fellow dev` kept drawing on the server with the props of before** when only the file of their types changed.
- **`fellow dev` in a project reached through a link** did not find its modules at the start.
- **The logs did not hide the password of an address without a user** (`redis://:secret@host`) **or of a scheme that is not a database** (`https://bot:secret@host`, `https://token@host`). `redact()` hides them, and so do the audit and the log of the MCP server. A long text made on purpose no
  longer keeps the server busy while it is read.

## 1.0.0-beta.14 (2026-12-26)

What an agent leaves is checked before its turn ends ([ADR 0060](packages/core/docs/adr/0060-what-an-agent-leaves-is-checked.md)), and an API begins with keys and
limits ([ADR 0061](packages/core/docs/adr/0061-api-keys-from-the-terminal.md)).

### Added

- **`fellow hook stop --check`,** which a new project has in Claude Code and Antigravity. When the agent wants to end, Fellow runs the check of the project on what changed since the session began, with the tests of what changed.
  What does not pass goes back to the agent, with the fix. What the agent may not solve is said to the person. When a task is going on, its Evidence Report is written. When nothing changed it takes about 0.1 seconds.
- **`fellow agent:setup --gate`** turns it on in a project that exists. It changes only the files of the hooks, and `fellow upgrade` says that it is off.
- **`fellow check --tests --affected --since <ref>`:** what changed since a commit, as in `fellow test`.
- **`fellow apikey:create`, `apikey:list`, `apikey:rotate` and `apikey:revoke`.** A key is of one tenant, does only what it was given, and is shown once, with a request to try it. A permission that no module declares is refused, with
  the name that was probably meant. In production, or in a database of another computer, a person confirms: at the terminal, or before, with `fellow approve secrets "<command>"`, for one time.
- **An unknown command is answered with the one that was probably meant,** or with what its family has: `make:action` lists the `make:` commands.

### Changed

- **`fellow new --template api` comes with PostgreSQL, API keys and rate limits,** and with `GET /api/whoami`, which says whose key it is. It had one public route and no database. For an API without a database:
  `--stack '{"kind":"api","database":"none"}'`. The Stack Advisor proposes the same for an API: keys, and several tenants.
- **The first steps have one command less:** `fellow new` already writes the skills, so `fellow skills:install` is not one of them.
- **The command that makes an application says `@latest`:** `bunx @fellowframework/cli@latest new`. Without it, `bunx` asks npm for a newer version once a day, and the application came out of an older Fellow than the page that showed the steps.
- **`--affected` runs also the tests of no module** (`tests/`, `src/`) when something outside the modules changed. Changes in folders that begin with a dot, such as the plan of a task, no longer make every test run.
- **`fellow check --tests` keeps in `.fellow/local/`, out of git, which content passed,** so that nobody waits for the same check twice.

### Fixed

- **The hook of an agent did not see `fellow approve` in every way of calling it:** `bunx @fellowframework/cli@latest approve`, `bunx -p @fellowframework/cli fellow approve` and `bun --cwd . fellow approve` passed. The command itself refused
  them, because it needs a person at a terminal. Now the hook does, too, and it asks about `fellow deploy` in the same forms.
- **A merge conflict in `.fellow/approvals.json` ended `fellow check` and `fellow build` with an internal error.** Two branches that approve something meet on the same line. Now it is said, with what to do, and until it is solved nothing in
  the file counts as approved.
- **The hook at the end of a turn checked nothing when the agent was in a folder inside the project.** It looks for the project above it.
- **`fellow db:query` showed a password hash that the query called by another name** (`select password_hash as p`). The logs, the audit and the queries now recognise password hashes and Fellow's API keys by what they are, and `fellow check` finds a
  Fellow key written in the code.
- **`fellow intel` read the comments of `app.ts` as configuration,** and called an API for several tenants a `saas`.
- **`fellow make:auth` in an API wrote a login page,** with no front end to show it. Now it writes the module without the page.
- **The instructions of a new project sent the agent to `.fellow/stack.json` and `docs/adr/0001-stack.md`,** which only exist with `--stack`.
- **`fellow openapi` said that every bearer is a JWT.** With `apiKeyBearer()` it says API key, and a route with a limit has its 429, with `Retry-After`.
- **`fellow context --semantic` did not say when it had searched by words only.** It says so, and why.

## 1.0.0-beta.13 (2026-12-26)

The first steps work as they are written ([ADR 0059](packages/core/docs/adr/0059-the-first-run-asks-for-nothing.md)). Followed word for word, in an empty folder, the quickstart stopped in all of the seven
templates. Now all of them end with the application open and, in `saas`, with a person who signed in.

### Added

- **`fellow dev` makes the secret of this computer** when `FELLOW_SECRET` is empty: `.fellow/local/dev-secret`, out of git and readable by its owner only. The other commands use it. Production neither makes it nor reads it.
- **Every template with a database has `docker-compose.yml`,** with the role that owns the tables and the one of the application. Only `fellow new --stack` wrote it. `docker compose up -d --wait` ends when the roles exist, and
  `POSTGRES_PORT` chooses another port.
- **The `saas` template comes with the operations dashboard on,** and with a role for who opens it, `accounts.operator`.
- **`modules/accounts/seed.ts` of a new application takes the name of the tenant and makes the password,** which it shows once. It asked for the id of the tenant, and for a password that stayed in the history of the terminal.
- **`fellow new --json` answers `next`:** the commands up to the running application. The README of the application has the same ones.
- **`make:resource` creates the module when there is none.** The commands that the site and the README show for a first feature stopped at the first one. It ends with 0 where it ended with 2.
  A name that is almost the one of another module is taken for a slip, and still refused.
- **FW-STACK-008** (warning): a stack was given a key that is not an answer, such as `template`. It was left out in silence, and the application came out as another one.
- **`bun run first-steps`,** in this repository and in its CI, follows the quickstart of each template for real on every push, up to a first module that passes the strict check.

### Changed

- **`fellow doctor` warns about what the next command solves.** With an empty database, or without `FELLOW_SECRET` outside production, it ended with 3, and `fellow doctor && fellow migrate` never migrated. It ends with 0. In
  production a missing secret is still an error.
- **`fellow migrate` ends with 0 in an application without a database.** It ended with 3, so the same release step did not serve every application.
- **A generator that writes routes or pages brings `src/fellow.gen.ts` up to date,** and says so in its plan. `fellow check` accused the file right after the generator ran.
- **The hook of an agent does not ask about `cp .env.example .env`** when there is no `.env` yet and the example is the one beside it. It is a step of the quickstart, and nothing secret is written or lost. Over a file
  that exists, or from another folder, it still asks.
- **`fellow_get_quickstart` and the documentation have the steps of each template.** One list served all of them, with commands for a database that some do not have.

### Fixed

- **A role may grant `fellow.ops.view`.** FW-ROLE-002 refused it in every module, so nobody could open the dashboard as the documentation turns it on.
- **`fellow doctor` says what starts the database,** what to do without `.env`, and tells apart a port where another PostgreSQL answers.
- **The tests of contracts of a new application verify all of its routes.** The sign-in had nobody to sign in, so its answer was never compared, and the first report said 5 of 6.
- **Tests run with `.env` as `.env.example` leaves it.** An empty `FELLOW_SECRET` was taken for a secret.
- **`fellow build` does not suggest `npx`** at its end: there is only Bun.

## 1.0.0-beta.12 (2026-12-26)

1.0.0-beta.11 with one correction. That version is on npm and has no release on GitHub: two of its own tests depended on where they ran.

### Fixed

- **"No test ran" gives the reason alone.** For a person and for GitHub, Bun writes the name of the file before the error, and the message carried it (`a.test.ts:`, `::group::a.test.ts:`).

## 1.0.0-beta.11 (2026-12-26)

What a run of the tests did not see is said, and so is what a project has off.

### Added

- **`fellow upgrade` and `fellow upgrade:check` end with what a new project has on and this one does not,** each with what turns it on: the linter, the types of `.vue` files, tests of contracts, a check that warnings fail, the workflow, the lock on access, `session.current`, `verifyStatus`, two database roles, `atomicAudit` and the types of the browser. What is new never turns itself on, and nothing said that it was there: eight applications were upgraded with all of it off. `data.off` with `--json`.
- **`fellow test` says how many routes the tests of contracts verified,** and what each of the others needs. A route that refused every case it received was only in `--json`, under a green line. `fellow check --tests` gives the count.
- **A broken contract is an error in the file of the route,** with the input, the cause and the `replay` that repeats the case. Only the first line of the message came through, and the next run, which draws other values, could pass.

### Changed

- **New projects do not have `no-control-regex` in the linter.** In eight applications it accused eight lines, and all of them were right: they take control characters out of what a person sent.

### Fixed

- **Applications made with the templates `api` and `web` for React have `atomicAudit` too.** They begin without a database. The resource created later had routes with `atomic: true`, and their audit rows were written apart from the change.
- **The release notes that `fellow upgrade` prints** have what 1.0.0-beta.8 and 1.0.0-beta.10 changed for an application that exists.
- **`fellow test` never shows the result of an earlier run.** When Bun stopped before the first test (a file that is not there, a `preload` that fails), the report of the run before was read, and the summary could say that everything passed. It says now that no test ran, and why.
- **A migration that isolates tables in a loop over a query** is read by the lists of the query alone. The names it leaves out (`tablename <> 'notes_plans'`) were taken for isolated ones when there was no database to ask.

## 1.0.0-beta.10 (2026-12-26)

Locks that hold while the application runs ([ADR 0058](packages/core/docs/adr/0058-locks-that-hold-while-the-application-runs.md)). Everything new here is *Preview*: new projects have it, and the others change when they ask.

### Added

- **`session.current` in `app.ts`:** what a person may do is asked on every request, so a role that is taken away is gone at the next one, and not when the session ends. A real-time channel that stays open asks it every minute. `maxSeconds` lets a session go on while it is used, up to a limit.
- **`recentSignIn(seconds)`** asks for a new sign-in before a signature, a new password or a key. `identity.signIn` says when the person signed in, and how.
- **`apiKeyBearer({ permissionsOnly: true })`:** a key enters only the routes and channels whose permission it has. It entered everything that asks only for a login. FW-ROUTE-017 says what an application has of these.
- **`atomic: true` in a route:** what the handler writes, its `audit` and the answer kept for a retry are saved together, or nothing is. An answer from 400 on saves nothing. With `atomicAudit` in `app.ts`, FW-ROUTE-018 says where a change is recorded apart.
- **Two database roles:** with `FELLOW_MIGRATE_DATABASE_URL` the tables belong to a role that only the migrations know. The application reads and writes rows, and cannot switch off row-level security, nor change or remove an entry of the audit trail. `fellow doctor` says which arrangement a database has. New projects, their Docker database and their CI have both roles.
- **`rateLimit({ by: ['ip', 'body.email'] })`** counts combinations, with fields of the input: each account has its own attempts, and a whole office signs in from one address.
- **`endSessionUrl()` of the OpenID Connect client** gives the address that ends the session in the provider too.
- **`agent.run(prompt, { signal })`** stops an AI run between steps and tools.

### Changed

- **A session is written to at most once a minute,** and not on every request. The same server answers about 43 thousand requests a second where it answered 20 to 28 thousand.
- **An open real-time stream ends within a minute** of the session, the key or the token it was opened with. It went on for as long as the connection.
- **`fellow make:auth`** writes `session.current`, a limit for each account and one for the address, and `removeMembership`. **`fellow make:resource`** records who created what, in the same transaction.
- **The access a person approves** has the functions that `session.current` runs, and `permissionsOnly`.
- **`fellow test` and `check --tests` leave out `FELLOW_MIGRATE_DATABASE_URL` and `DATABASE_DIRECT_URL` of `.env`** when the shell gives another `DATABASE_URL`: they are of another database.

### Fixed

- **The entries of an audit trail have the times of their order.** The time came from the application, before the lock of the chain, and two entries of the same moment could be the other way round.
- **`audit()` inside a transaction without a tenant** is recorded in the tenant it names.
- **Removing old audit entries never leaves a hole in the chain:** it takes them from the beginning, and stops at the first that is still kept.
- **A workflow started inside a transaction** is saved with it, as a job already was.
- **A wrong database address is told with the name of its variable,** and never with the address, which has the password.
- **A channel that becomes public waits for a person** ([ADR 0054](packages/core/docs/adr/0054-what-waits-for-a-person.md)), as a route does. The approval took it for a channel of the tenant.
- **A name that a file does not export** is told as an error of the application, with that file (FW-CLI-071), and not as a bug of Fellow.

## 1.0.0-beta.9 (2026-12-25)

The check goes on to the screen ([ADR 0057](packages/core/docs/adr/0057-the-browser-side-is-checked-too.md)). What is new is *Preview*.

### Added

- **`.vue` files are type checked, script and template,** on Bun alone, through Vue's own content mapper. New projects have it; the others turn it on in three steps (`fellow docs vue`).
- **FW-PAGE-004 compares each page with the component it shows,** and says what the component asks for and the page does not give, with the path (`items[].author.email`).
- **`datesAsText` in `app.ts`:** the types of `api` and of the props of a page say what the browser gets, where a date is text. New projects have it. `AsJson<T>` says the same of one type.
- **`strictForms` in `app.ts`:** `form.data` has the fields of the route's body, so a misspelt one is an error, and a number that starts empty may be empty. New projects have it.
- **`localDateTime` and `dateTimeOf`** in `@fellowframework/vue` and `@fellowframework/react`: a date and time in the zone of the person who types it.
- `@fellowframework/vue` has types for `popover`, `popovertarget`, `webkitdirectory`, `head-key`, `<search>`, `<fellow-ask>` and `<fellow-comments>` in templates.

### Changed

- **A field that started as `null` and was cleared is sent as `null`,** and not as an empty text.
- **With SSR the component gets on the server what it gets in the browser.** A date was a `Date` on one side and a text on the other.

### Fixed

- **The form of `make:resource --page`:** a number with decimals was refused by the browser, a date and time was read by the server in its own zone, and an optional field that was cleared was refused.
- **`<fellow-ask>` in a new Astro site** did not appear: the page imported the package without the element, and gave its text in an attribute that does not exist.
- **Content mappers are found in a `tsconfig.json` with comments.**
- **The rules of the linter in new projects** refused code that is right: an error that was caught and is thrown again.

## 1.0.0-beta.8 (2026-12-25)

Mistakes that compile are said before they are merged ([ADR 0056](packages/core/docs/adr/0056-mistakes-that-compile.md)). Of thirty planted in a new project, its own check refused 8 and refuses 26. The rules are *Preview*, and all of them are warnings.

### Added

- **Rules that follow a value through the code:** an `update` without `where` (FW-SQL-004), text of the request glued into a query (FW-SQL-005), a query for each item of a list (FW-SQL-006), a sum done with a value read before (FW-SQL-007), a secret in the log (FW-CODE-007), an address of the request that the server opens (FW-CODE-008), a route that changes data with a permission to read (FW-ROUTE-015), a contract that takes anything (FW-ROUTE-016), an error no contract declares (FW-ROUTE-014) and a module without the test of contracts the others have (FW-TEST-004).
- **`fellow check` runs `bun lint`** when `bunfig.toml` has `[lint]`: a forgotten `await` is a finding (FW-LINT-001), and so is a linter that read nothing (FW-LINT-002).
- **Keys, passwords and `.env` in git** are findings (FW-SECRET-001). The value is never printed.
- **`fellow make:ci`** writes the workflow of GitHub Actions and the rules of the linter that new projects have.
- **`// fellow:allow <id> <reason>`** answers a warning about code that is right. What was answered is listed in the check and in the Evidence Report. In a migration that already ran, the comment changes nothing: `fellow migrate` now compares what a migration does, and not what is written around it.

### Changed

- **New projects are strict from the first commit.** `bun run check` is `fellow check --strict --tests`, `.github/workflows/ci.yml` runs it on a PostgreSQL 19 with a role that row-level security applies to, and each module gets the test of its contracts with its first route.
- **`fellow build` refuses a contract that is not finished:** a route without `id` or `handler`, or a page without `props`. It built them before, and they answered 500 to every call. It also refuses a list where `access` takes one permission: whoever had it was refused by the server. What was served before is still served.
- **The names of a secret in Portuguese and Spanish are hidden** (`senha`, `segredo`, `contraseña`, `chave_api`) wherever `password` was: logs, audit rows, error details and what an AI agent receives. A value that is only true or false is shown, unless `redactKeys` has its name, and so are words that only have the letters of one, such as `secretary`.
- **The Evidence Report has everything `fellow check` reads,** the warnings left in the files of the task among its risks.

### Fixed

- **A project half written no longer breaks the commands.** Nine of them, `fellow context`, `check`, `openapi` and `build` included, failed with an internal error when a route had no `access` yet, or no `path`.
- **An address that the router does not take** (`/api/records/:`, `:id` twice, more than one `*`) is an error of `fellow check` that says where and why (FW-ROUTE-019). `fellow check` passed, `fellow build` failed without naming the file, and `fellow dev` ended with an internal error.
- **`fellow dev` follows a contract that changes.** Another `path`, `method` or `id` in a file that was there asked for the server to be stopped and started by hand. Now it answers at the new address on the next save, and the client types are written again.
- **A route that somebody is still writing no longer takes the development server down.** The others go on answering, the terminal says what the route lacks, and it works on the save that finishes it. `fellow dev` also starts with such a route.
- **`fellow dev` no longer runs your files in its own process.** To know what a contract says its file has to run, and one that had failed once, or that another file had imported, stayed as it was read first until `fellow dev` was started again. Each reading now has a process of its own, which ends with it: what a file imports is as it was saved, and a timer at the top of a route no longer runs once more for each save. A file that waits for what does not come is named after 10 seconds, and the next save goes on. A folder of a module that moves out of `modules/` takes its routes with it. Starting, reloading and following a new address take as long as before (measured on an application with 158 page modules).
- **An error of the application is told with its file and line** (FW-CLI-071), and not as a bug of Fellow. So is one of another package of the same repository.
- **The tests `fellow make:route` and `fellow make:page` write pass in a project with `moduleActivation`.** They did not turn the module on.
- **What the generators write runs, whatever the name.** A field called `order` or `end`, which SQL reserves, is refused with the reason, and not when the migration runs. An entity may be called `case`, `class` or `package`: its factory did not compile.
- **The generated test of repeated sign-in no longer fails when the minute turns** in the middle of it.
- **A database that does not answer while the tests run is told as such** (exit 3) with Bun 1.5, whose message changed, and not as wrong code.
- **`package.json` is read as Bun reads it,** with comments and a comma at the end.
- **`fellow approve`, `deploy` and `test --affected` work, or say why not, without git installed.**
- **A folder that does not exist is a wrong command** (exit 2), and not an internal error.

## 1.0.0-beta.7 (2026-12-25)

`fellow context` finds the files a request is about ([ADR 0055](packages/core/docs/adr/0055-context-from-the-content.md)).

### Changed

- **The context of a request is read from the content of the project,** and not from the names alone. On 115 real changes that were kept apart for the test, 6,000 tokens show 74% of the files the change touched. They showed 12% before, and a plain search for the words shows 37%. In the exact lines it ties with the search: an agent still opens the files it will change.
- **The list without excerpts comes from the same ranking:** the first ten results had 8% of the files of a change, and have 41%.
- **Every file of code takes part,** also the components and helpers that no contract names.
- **From each file come the places that have the words,** and not its first lines. A file comes once, with the lines of each place in `source.ranges`.
- **Tests and documentation are named, and not shown.** The instructions of the project are left out: an agent already has them.
- **`usedTokens` counts what is sent,** names and escapes included.

## 1.0.0-beta.6 (2026-12-25)

Who gets in, what goes to production and what a tenant has wait for a person ([ADR 0054](packages/core/docs/adr/0054-what-waits-for-a-person.md)). Everything new here is *Preview*.

### Added

- **`fellow build` refuses more access than a person approved.** With `approvals: ['auth.change']` in `app.ts`, which new applications have, a role that gains a permission, a route that opens, a check that leaves and a login that changes wait for `fellow approve`. Less access never does. What was approved is in `.fellow/access.json`, to be read and reviewed.
- **`fellow deploy`** puts a commit in production with the command `operations.deploy.run` declares, after a person reads what came after the last one. `fellow deploy --check` says whether a commit is approved, for a script or a job of CI.
- **`approvals: ['entitlement.change']`:** turning a module on or off, or granting an entitlement, asks a person first.
- **The hook of agents asks before a deploy or a secret:** the commands of 30 tools that publish or change a secret (`docker push`, `kubectl apply`, `wrangler deploy`, `gh secret set`, `vault kv get`), the deploy `app.ts` declares, whatever folder it is called from, and printing `.env`.
- **Claude Code tells the person what waits for them** when the agent stops, without another turn of the agent.
- **FW-APPROVAL-003, FW-DEPLOY-001, FW-DEPLOY-002 and FW-AGENT-007.**

### Changed

- **`fellow new` leaves the typed client written** before `bun install`, and the project type checks at once.
- **In an application with the lock, a task no longer asks for `auth.change` by the files it touched.** A comment in `app.ts` asked for one.

### Fixed

- **The hooks of Claude Code run from any folder.** They ran `bun fellow` where the agent was, so after a `cd` they failed and nothing was guarded. `fellow upgrade` fixes a project that has them.
- **`fellow upgrade` keeps what you wrote in `.claude/settings.json` and `.agents/hooks.json`.** It replaced the whole file, permissions included.
- **`fellow upgrade` keeps an exact version exact.** It turned `1.0.0-alpha.60` into a range, and the next `bun install` could bring another version.
- **`fellow docs:check` reads as a command only what is written as code,** and leaves what is quoted to the command in the quotes.
- **`fellow token` is refused with `FELLOW_ENV=production` too.**

## 1.0.0-beta.5 (2026-12-25)

Backup, alerts and cost are declared in `app.ts` and compared with what happens ([ADR 0053](packages/core/docs/adr/0053-operations-declared-beside-the-application.md)). Everything new here is *Preview*.

### Added

- **`operations` in `defineApp`:** how often the database is copied and for how long the copies are kept, who is told when something stops, and how much AI may cost each tenant in a month. The boot refuses a declaration that cannot be followed.
- **`fellow backup --due`** makes a copy when the declaration says it is time, reads it from beginning to end, checks that it is of this database and of now, records it, and deletes the ones it made that are past their time. The server's cron calls it as often as it likes. When a clock looks wrong it deletes none of them and tells people, and a database restored from a copy leaves the ones of the original.
- **Alerts by e-mail from `fellow work`,** in production: no recent verified copy, a job that waits too long, too many requests failing. One message per episode and address. A mail server that does not answer holds neither the queue nor the worker.
- **A monthly ceiling on the cost of AI** by tenant, counted from what the providers report. Past it, new runs answer 429 before the provider is called.
- **`fellow ops:sheet`** writes the operations sheet, in English or Brazilian Portuguese: what runs, what is copied, who is told, what is deleted and what is isolated, declared beside seen. The dashboard has the same comparison.
- **`fellow doctor` fails in production** when the copy is late, when the alerts would reach nobody, or when no worker has looked at their conditions for three hours, counted from `fellow migrate` when none ever did. It also fails when `DATABASE_DIRECT_URL` leads to another database.
- **FW-OPS-001, FW-OPS-002 and FW-OPS-003:** a declaration that cannot be followed, alerts that nothing sends, a backup whose credential nobody is told to set.
- **`worker.silentSeconds` in `/__fellow/ready`:** how long ago a worker last gave a sign of life, for the monitor outside.

### Changed

- **A worker that stops leaves its row** in `fellow_workers`, with the time it stopped, until another one starts, and so does `fellow work --once`. It was deleted at once, so nobody could tell when the last one had left.
- **An executable of the `compiled` profile reads what is imported on demand when it is asked for,** and not at the start: 3 MB less memory and an 8 ms faster start in the reference application, which can send e-mail with nodemailer.

### Fixed

- **`fellow restore` writes in the database of `DATABASE_URL`, and in no other.** With `FELLOW_BACKUP_DATABASE_URL` set it wrote in that one: when that role may write, a rehearsal that changed only `DATABASE_URL` replaced the database in use. It names the database before it begins, in the approval and in its answer.
- **An approval to restore is for one copy, one database and one time.** It stayed valid for whatever database the environment had later. It is used up before the first write, and comes back only when nothing changed.
- **`fellow restore` refuses a copy of the schema alone,** which emptied the database and said that all was well. It also says which rows it left out, when somebody added some to a table of an extension.
- **`fellow approve` takes a copy of any size.** It read the whole file into memory, and stopped at about 4 GB. Where it cannot write the approval, as in an image whose user does not own `.fellow/`, it says so before it asks.
- **What `fellow backup` writes is readable only by its owner,** and a copy that fails leaves no file.
- **Applications that share a directory never write the same copy.** The name is a date, and two that began in the same millisecond took the same one: the file ended with the data of one of them, and both said that all was well.
- **`fellow restore` gives the tables back to the application.** They came back owned by the role of `FELLOW_BACKUP_DATABASE_URL`, and the application could not read them. It restores with the role of `DATABASE_URL`, refuses a `DATABASE_DIRECT_URL` with another one, and leaves the extensions that are installed, with their schemas and tables, as they are: dropping PostGIS or `vector` takes the administrator who installed it.
- **`fellow restore` works with client tools newer than the server.** From 17 on, `pg_restore` begins with a setting that a server before 17 refuses, so a copy could be made and not put back.
- **`fellow backup` and `fellow restore` no longer put the password of the database in the arguments** of `pg_dump` and `pg_restore`, which every user of the machine could read while they ran.

## 1.0.0-beta.4 (2026-12-25)

A module says what it wants, and Fellow writes the how ([ADR 0052](packages/core/docs/adr/0052-intent-declared.md)). Everything new here is *Preview*.

### Added

- **`search` in `defineEntity`, and `fellow make:search`.** The entity names the text fields people search by, and the command writes a stored column and its index, two queries, a route and a test. "joao" finds "João", by any word or by the beginning, under forced row-level security and without an extension. With 100 thousand rows per tenant, 20 to 30 ms by words and 0.2 ms by the beginning (`benchmarks/search`).
- **`fellow_fold`, `fellow_search_text` and `fellow_words`** in the database, created by `fellow migrate`: text without accents, capital letters or the quotes of a word processor, to compare in any query.
- **FW-ENTITY-003:** `fellow check` says when the database does not keep the search an entity declares.
- **`-- fellow:vacuum <table>`** in a migration: `fellow migrate` vacuums the table after the commit, so that PostgreSQL reads its indexes without the table from the start.
- **`work` in `defineJob`:** `delivery` (e-mail, webhook), `collection` (an outside source) or `once` (expensive, or that must not happen twice) decides the attempts, the waits and the timeout. A job declared `once` does not run again on its own, not even when its worker is lost. `fellow make:job --work` writes it.
- **`cache.take(key)`** reads a value and deletes it in one step, so that of all who ask only one gets it: for login tickets and anything else used once. In memory, PostgreSQL, Redis, Valkey and KiviDB, and in a store of the application.
- **`fellow intel --json` lists the jobs of each module,** with the numbers they run with.

### Changed

- **`fellow make:route` writes an optional body,** as a route with no field yet has nothing to ask for. A `POST` without a body answered 422. Rounds with real agents found it ([`benchmarks/agent`](benchmarks/agent/README.md)).

### Fixed

- **Many transactions that write to the audit log at the same time do not stop the process.** `audit()` and `runAsTenant()` write apart from the transaction that calls them, on a second connection. As many of those transactions as the pool has connections (`FELLOW_DB_POOL_MAX`, 10) waited for each other for ever, and every request after them too. What runs apart from a transaction now has up to 4 connections of its own.
- **The cache and the channels work again when Redis comes back.** After half a minute away, the client gave up, and only a new process connected again. Until then every request waited for up to 31 seconds. A command now waits for two seconds, which is a restart, fails at once after that, and works as soon as the server answers.
- **A job that stops its worker every time is given up.** It was taken over again without end. It now goes to the dead state after its attempts and one more, with the reason. A worker takes back one lost job at a time, so the ones that were running next to it are not lost with it again.
- **A job whose worker was lost waits its own timeout to be taken over,** and not the longest one among all jobs.
- **A job that ends while the database is away is recorded when it comes back.** It stayed as running, and ran again.
- **Workers find the next job by the index, however many wait.** Every search sorted all of them: with 100 thousand waiting, a worker went through 82 jobs per second, and now 448.
- **A worker lets go of the clock of each job when the job ends.** It kept them, with what the job had received, until the timeout: 110 MB after 5,000 quick jobs of 20 KB each.
- **A workflow past its `timeout` undoes what it did,** as the documentation says, and it wakes up for that when nobody answers. It failed without undoing, and only when a signal came.
- **A workflow step may return a number or a boolean.** PostgreSQL refused to keep it, so the step ran again at every attempt and the workflow failed. It was the same with the result of a workflow, its input and the payload of a job.
- **A workflow step that takes more than five minutes runs once.** Another worker then took the workflow over and began the same step, next to the first. The two wrote over each other, and what one undid the other did again. A run now holds its workflow while its process lives, and one that lost it writes nothing more.
- **With `Promise.all` in a workflow, the steps that are running when a branch waits or fails are kept.** The run left without them, so they could run twice, or never be undone.
- **Undoing a workflow has attempts of its own.** After the last attempt it had a single try, and one failure left the rest as it was. When the worker stopped in the middle, the next one ran the workflow forward again, and could ship what had been refunded. What cannot be undone, because the code changed, is named in the error.
- **A wait in a workflow counts from when it begins.** It counted from the start of the run, so after a step of ten minutes `waitForSignal(name, { timeout: '5m' })` returned at once, and nobody could have answered.
- **A job that waits for a workflow another worker holds loses no attempt.**
- **An event stream whose channels do not all open is let go of.** Each browser that tried again while Redis was away left one behind.
- **`redirect()` inside `transaction()` redirects.** The answer had the address and the status 200.
- **The cache in memory lets go of what expired.** An entry only left when somebody read it again, and nobody reads the counter of a rate limit whose window ended. A process with 1,000 visitors per minute on such a route kept 340 MB after a day.
- **`fellow intel` and `fellow doctor` work in an application without migrations yet,** and in one with a login page and no database. They stopped with an internal error when `app.ts` or a job already asked for PostgreSQL.

## 1.0.0-beta.3 (2026-12-25)

`app.checkContracts()` calls every route of a module with values nobody chose and compares each answer with the contract ([ADR 0051](packages/core/docs/adr/0051-contracts-checked-with-drawn-values.md)). Everything new here is *Preview*.

### Added

- **`app.checkContracts()`.** Input the contract accepts never answers 5xx and the answer matches `output`; input it refuses answers 4xx without running the handler; so do callers without a login, a permission or a tenant; a repeated `Idempotency-Key` gets the first answer. Every field is tried at its limits, in an input the route takes, then 25 drawn inputs look for combinations. A failure prints the input, the error the answer hides and how to repeat that one case. It needs fast-check, an optional development dependency.
- **`fellow make:contracts <module>`** writes the test. On the reference application it sends 202 accepted inputs to six routes in under two seconds.
- **The report says what it did not verify, and why:** a route that only answered 404 because no row was in the state it needs, one that calls an outside service (no `fetch` leaves the computer while the check runs), one whose input cannot be drawn.
- **The Evidence Report counts both checks.** It has what `fellow check` read from the system and the contracts, and lists each changed route whose contract no test verified.
- **Ids with a type of their own.** `make:entity` and `make:resource` write `documentId = z.uuid().brand<'records.document'>()`: the id of one entity does not compile in the place of another's. `make:route` uses it for the entity its path names.

### Changed

- **Generated fields accept what the column and the service take.** `int` is `z.int32()`, and `string` drops the spaces at both ends before it asks for one character, so a blank is refused.
- **`testIdentity({ via })`** keeps the value. It was accepted and ignored.

### Fixed

- **Text PostgreSQL cannot keep answers 422, not 500.** A NUL character, or half of a surrogate pair in a `jsonb`, is named with its field.
- **`app.checkIsolation()` works with modules that ask for an entitlement.** Its two tenants now have what the modules ask for.
- **`app.close()` removes the workflows, events, notifications and quota usage of the tenants a test created.** They stayed in the local database, where `fellow check` counted them as waiting work.

## 1.0.0-beta.2 (2026-12-24)

`fellow check` reads the whole system: the queries of the code against the database, and what each route reaches ([ADR 0050](packages/core/docs/adr/0050-check-reads-the-whole-system.md)). Everything here is *Preview*.

### Added

- **Queries that PostgreSQL refuses (FW-SQL-001, error).** Each query written with `sql` is prepared and planned in a read-only session, with the types the driver sends. A renamed column, a wrong type or an `on conflict` without a unique index fails `fellow check`, not the first request.
- **Row types that promise something else (FW-SQL-002, warning).** `sql<Row>` is compared with the columns the query returns and with how they arrive: `count(*)` is a `bigint`, and a `bigint` is a string.
- **Routes that forget the tenant (FW-ROUTE-013, warning).** Calls are followed from each route, page and schedule without a tenant, through services, jobs, workflows and listeners, to the tables under forced row-level security. The message shows the way.
- **Indexes that row-level security leaves unused (FW-SQL-003, warning)** and **entity fields without a column (FW-ENTITY-002, warning).**
- **Work already in the queue (FW-JOB-002 and FW-JOB-003, warnings).** `fellow migrate` compares the jobs, events and workflows waiting in the database with the code of the new release, before it takes over. `fellow check` does the same in development.
- **`fellow intel` says what each entry does:** the tables a route, page, schedule, job or workflow reads and writes, and the work it starts.
- **What was not verified is said.** Without a database, with a pending migration or without TypeScript 7.1, `fellow check` passes as before and names what it left out, in the text and in `data.system.notVerified`.

### Changed

- **FW-MIG-003 believes the catalog.** A table whose row-level security is turned on in a loop is no longer accused when the database shows it is protected.
- **`fellow check` takes longer, because it reads more.** On the reference application, 449 ms instead of 302, or 414 without a database, and the difference grows with the application. In production nothing changed: the 41 measures of `benchmarks/profiles` against 1.0.0-beta.1 stayed within the noise (medians of five alternated rounds).

## 1.0.0-beta.1 (2026-12-24)

The first beta. Fellow runs on Nitro 3 stable and the public contract is frozen: nothing that exists breaks, and what is new from here on is marked *Preview* until the release candidate ([ADR 0049](packages/core/docs/adr/0049-beta-with-validations-to-do.md)). Three validations have not been done yet, and the release candidate waits for them: a measurement with real agents, a module built and published by an external author, and a security review.

### Changed

- **Nitro 3 stable.** Pinned to `3.0.26122300` (it was `3.0.261211-rc`). `fellow upgrade` raises `nitro` in the application's `package.json`, and `fellow doctor` warns when the installed version is not the tested one. The `nitro` peer of `@fellowframework/core` no longer accepts the old `3.0.0` on npm.
- **`fellow dev` shows a changed route sooner.** From saving the file to the first answer of the new code: 229 ms instead of 365, for about 6 MB more memory. In production nothing changed beyond the noise of the measurement. Medians of ten alternated rounds against 1.0.0-alpha.60 on the reference application (`benchmarks/profiles`).
- **`fellow dev` answers only this computer,** Nitro's new default. Another device gets a page that asks for the code shown in the terminal. The new `--allow app.test,192.168.1.0/24` lists the names and addresses that need no code.
- **Builds use only what the project installed.** Nitro stable downloads optional packages it misses during a local build; Fellow turns that off.
- **New modules and applications declare `^1.0.0-beta.0`.** `^1.0.0-alpha.0` accepts the beta and needs no change.
- **npm tags.** Pre-releases are published as `beta`. `latest` and `alpha` follow them until 1.0.0.

### Fixed

- **A worker claims no more jobs than it has free slots.** While PostgreSQL believed `fellow_jobs` was small, as in a new application, its plan could repeat the search for ready jobs for every row, and one claim took them all. `fellow work` then ran more jobs at a time than `--concurrency`; `fellow work --once`, and `runJobs()` in tests, ran one and left the others marked as running for five and a half minutes, with one attempt spent. The search now runs once. Expired cache entries are pruned the same way.

### Documentation

- `versioning.md` says what the beta promises and what it does not. The entry criteria it used to list for the beta are now those of the release candidate, as in the roadmap; ADR 0013 and ADR 0014 are amended.
- `getting-started.md` explains how to open `fellow dev` on another device.

## 1.0.0-alpha.60 (2026-12-23)

### Fixed

- **`fellow build` works in a project that declares `contentMappers`.** The default `aot` profile stopped with `FW-ERR-build.compile_failed` (`TS18068: Content mappers require the '--runExternalCode' command line flag`) when `tsconfig.json` listed a content mapper such as `@vue/content-mapper`: Bun's ahead-of-time compiler reads the nearest `tsconfig.json`, and no flag allows mappers there. The executable is built from JavaScript that is already bundled, so the application's `tsconfig.json` no longer reaches that step. `fellow check` still uses it, mappers included.

## 1.0.0-alpha.59 (2026-12-23)

Security fix for applications that sign people in with `createOidcClient`: upgrade, then read the notes in `upgrading.md`.

### Security

- **`createOidcClient` binds each login to the browser that started it.** State, nonce and PKCE proved that the application had started the login, not that this browser had: a callback link prepared by someone else signed the person who opened it in to the other account (login CSRF). `authorizationUrl()` now sets a per-attempt `HttpOnly`, `SameSite=Lax` cookie (`__Host-` over HTTPS) holding a random secret, only its SHA-256 is stored with the attempt, and `callback()` / `exchange()` refuse any other browser with `400 auth.oidc_state_invalid` without spending the attempt. `createEdgeAuth` already did this and is unchanged.
- **A form with many repeated fields no longer blocks the server.** The parts of a `multipart/form-data` body that share a name were copied into a new array for each part, so the time grew with the square of their number: a 10 MB body of empty parts held the process for over a minute, on every route with a body. They are now appended in place (11 ms for the same body), and a form with more than 1000 fields and files answers `413 request.too_many_parts` (`maxFormParts` on the route changes it).
- **A body without a declared length stops at the limit.** A chunked upload past `maxBodyBytes` was read into memory in full before the 413. It is now counted while it arrives and refused at the limit.
- **Production never writes an undelivered message to the log.** A notification channel left unconfigured (an `app.ts` that sets up mail only when `SMTP_URL` exists, for example) wrote the whole message to the log, invitation or password link included, and reported it as sent. With `NODE_ENV` or `FELLOW_ENV` set to `production` it now fails (`ok: false`) and logs only the notification's name.
- **The audit log no longer keeps the beginning of AI prompts.** `ai.run` entries had the first 120 characters of the prompt, often text of the person using the application, in a log that cannot be erased. They now have its length (`promptChars`); `auditPrompt: true` on the agent brings the excerpt back.

### Fixed

- **AI quotas count what was spent.** Only the estimated length of the prompt was charged, so answers, tool rounds and the system message were free. The rest is now charged when the run ends, fails or is interrupted (`recordQuotaUsage`).
- **A route that returns a `Response` no longer answers `200` with `{}`.** With a loose output schema the `Response` was serialized as JSON and its content lost. A route that declares a `contentType` other than JSON may now return one, with `output: z.instanceof(Response)`: this is how `toSseResponse()` of an AI agent, documented since 1.0.0-alpha.53, reaches the browser (`fellow docs ai` has the route), and how one route serves images of several types. Any other route answers `500 contract.output_invalid` and the log says what to return.
- **`notify` no longer reports a message nobody received as sent.** A recipient without an e-mail (mail) or phone (SMS, WhatsApp) returned `ok: true`. It is now `{ ok: false, skipped: 'no_address' }`, logged as `notification.skipped`. A channel of your own can return `{ skipped: 'no_address' }` too.
- **Parallel tests no longer fail with correct code.** `fellow check --tests --parallel` started one process per core on one database, where they took each other's jobs and together asked for more connections than PostgreSQL has. `createTestApp()` now keeps jobs in queues of its own process, which also stops a running `fellow work` from taking them (`sharedQueues: true` restores the old behaviour), and the free connections are split among the processes.
- **Running out of connections is reported as `infrastructure`, never as wrong code.** `remaining connection slots are reserved` was not recognized, one failure that was only a consequence turned the whole run into `code`, and a file that could not start was not explained at all. A service that a single test could not reach is now `FW-ENV-005` on that test, without hiding the failures next to it.
- **`useForm` (Vue) accepts values taken from page props.** An array or object nested in the initial values (`{ roles: props.roles }`) is a reactive proxy, and the form threw `DataCloneError` in the browser.
- **The image of the deployment guide runs migrations and workers of modular applications.** The recipe left out `tsconfig.json`, which defines the `~` alias, and `src/`: as soon as one module imported another through the alias, `fellow migrate` stopped with `FW-LOAD-001`. The suite now builds that directory from the guide.
- **`fellow check` says which files it did not type check.** Errors inside `.vue` files went unnoticed behind `No problems found.`, and `agents.md` said they were checked. The result now ends with the number of `.vue` files left out (`data.notTypeChecked` in `--json`).
- **Files in `public/` are revalidated.** Icons, logos and fonts outside `/_fellow/` went out with no cache rule, so a CDN could keep serving the old one after a deploy. They now have `Cache-Control: no-cache`; an unchanged file costs a `304`.
- **`app.checkIsolation()` fails the test when a tenant leaks.** It returned a report, and a test that did not look at `leaks` always passed. `reportOnly: true` returns the report.
- **Tests can read binary responses**: `bytes` next to `body` in the result of `app.call()` and `app.request()`.
- **`createOidcClient` recovers after a provider outage.** The promise of a failed discovery was kept, so one login attempt while the provider was down broke single sign-on until the process restarted. Discovery is retried on the next login, and an unreachable provider answers `503 auth.idp_unavailable`, as in `jwksBearer` and `userinfoBearer`.

### Documentation

- `routes.md` has a Content-Security-Policy and HSTS that work with Fellow pages, tried in a browser on the compiled `saas` template, and the production checklist asks for them.
- `auth.md` and `deployment.md` say that single sign-on with more than one web process needs a shared cache.
- `deployment.md` says that `fellow work` needs `NODE_ENV=production` too: it runs from source, and without the variable it still writes undelivered messages to its log.
- ADR 0047 (failures that passed unnoticed) and ADR 0048 (job queues per test process) record the decisions behind this version.

## 1.0.0-alpha.58 (2026-12-22)

Corrects what the framework says about itself: semantic search has shipped since 1.0.0-alpha.54 but was still listed as missing.

### Fixed

- **`FELLOW_MANIFEST.notYet`** no longer lists "Semantic search with embeddings". Optional hybrid semantic context search (`fellow context --semantic`, opt-in embeddings with lexical fallback) and pgvector `vectorSearch()` under forced RLS is described as available in `README.md` and `ROADMAP.md`.
- **[ADR 0025](packages/core/docs/adr/0025-zero-install-semantic-search-strategy.md)** is now "partially implemented": it separates what shipped (opt-in embeddings) from what is planned (contract graph, browser and OS embedders) and states that the gain for agents is still unmeasured. `knowledge.md` and `agents.md` follow it.
- **Counts**: `README.md`, `ROADMAP.md` and `packages/cli/README.md` said 20 MCP tools (there are 24), and `ROADMAP.md` said 56 validator rules (there are 57).

## 1.0.0-alpha.57 (2026-12-20)

Bun ahead-of-time compilation (`bun build --compile --aot`) is now the default delivery profile for Fellow applications ([ADR 0046](packages/core/docs/adr/0046-bun-aot-default-delivery.md)).

### Changed

- **`fellow build` defaults to `--profile aot`**: compiles the production output to native machine code in `.output/aot/<name>` with `.output/aot/public/` next to it, keeping `--compile-autoload-dotenv` enabled and `--trim` opt-in (`--trim` ignores `bunfig.toml`).
  - `--profile production` emits `.output/` run by Bun (`bun .output/server/index.mjs`).
  - `--profile compiled` emits a JIT single executable and supports `--target` cross-compilation.
  - `--preset static` and non-`bun` Nitro presets (without an explicit `--profile`) skip executable compilation.
  - Passing `--target` without `--profile` fails with exit `2`, directing users to `--profile compiled`.
- **Stack Advisor & templates**: added `'aot-binary'` to `STACK_DEPLOYS` as the default deploy target for server applications (keeping `'bun-server'` and `'compiled-binary'`). New non-Astro templates and `examples/records` set `scripts.start` to `./.output/aot/<name>` and sync `scripts.build`/`scripts.start` when `--stack` explicitly selects `bun-server` or `compiled-binary`.
- **Docs & ADRs**: added ADR 0046, updated ADR 0012/0043/0044 status links, updated `deployment.md` (default AoT `Dockerfile`), `operations.md` (documented graceful `startTelemetry()` fallback inside single executables), `services.md`, `cli.md`, `README.md`, and `packages/build/README.md`.

### Verification

- Full parity verified on linux-x64 (Bun 1.5.0, PostgreSQL 19.0) across `production`, `compiled`, `aot`, `aot --trim` and a standalone AoT copy with no `node_modules` (`.env` autoload, `/__fellow/ready`, RLS tenant isolation, Inertia visits, hashed `immutable` assets, 404/401/422, `SIGTERM` with open SSE).
- Redis 7.4, Valkey 9 and KiviDB cache contracts passed (19/19 each).
- OpenTelemetry probe inside AoT degraded cleanly (`telemetry.unavailable`, `{ started: false }`).
- 20 s soak test on `.output/aot/records` (32 concurrent workers, PG19 + Redis 7.4): 367,185 requests, 0 errors, 18,359 req/s, p50 0.57 ms, p95 6.42 ms, p99 7.86 ms, RSS 43.1 → 61.2 → 61.3 MB, clean `SIGTERM` exit `0` in 3 ms.

## 1.0.0-alpha.56 (2026-12-18)

Clearer onboarding documentation and cleaner doc navigation/descriptions in `@fellowframework/astro`.

### Changed

- **`@fellowframework/astro` doc grouping & descriptions**: moved `ai` from the fallback `More` group into `Build`, preserved underscores inside identifiers (fixing `FELLOW_CACHE` / `fellow_jobs` rendering as `FELLOWCACHE` / `fellowjobs` in card descriptions and `llms.txt`), and skipped colon-terminated intro lead-ins when building card summaries.
- **Onboarding & cross-links (`packages/core/docs`)**: `getting-started.md` now opens with what Fellow gives you and a 2-minute quickstart before version tables; `agents.md` lists `fellow simulate`, `db:explain`, `db:query`, and `context --semantic`; `vue.md` and `react.md` document `useAiStream`; `ai.md` links to `/docs/operations`.

### Fixed

- Updated remaining `fellow_audit` references in `ai.md` and `ADR 0045` to the real table name `fellow_audit_log`.

## 1.0.0-alpha.55 (2026-12-18)

Phase 3 of the four-pillar plan: live interactive operations control plane with zero external dependencies.

### Added

- **In-process metrics ring buffer (`@fellowframework/core`)**: bounded `METRICS_MAX_SAMPLES = 512` collector computing `p50`/`p95`/`p99`, throughput (`perMinute`), error rate, and sparkline samples for `requests`, `queries`, `jobs`, and outbound HTTP via Bun 1.5's `node:diagnostics_channel` (`undici:request:*`).
- **Live SSE ops stream (`GET /__fellow/ops/stream`)**: auth + permission gated stream disabling Bun's 10 s idle timeout, emitting `: ping` heartbeats and periodic `snapshot` events with clean abort cleanup.
- **Audited ops actions (`POST /__fellow/ops/action`)**: auth + permission + CSRF gated (session cookies require `x-csrf-token`; bearer tokens exempt) supporting `job.retry`, `job.cancel`, `workflow.cancel`, and `query.cancel`, logged and audited as `ops.action`.
- **Upgraded `/__fellow/ops` dashboard**: server-rendered inline SVG sparklines, Live SSE toggle, inline Retry/Cancel buttons, and per-response CSP script nonce (`default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-…'; connect-src 'self'`).

### Fixed

- **Tenant-scoped AI run telemetry in `/__fellow/ops`**: queries `fellow_audit_log` through RLS-scoped `sql` (fixing the previous `fellow_audit` table name and missing tenant context), and preserves finite numeric `inputTokens`/`outputTokens`/`totalTokens`/`cost` counters on `ai.run` audit entries while keeping string secret redaction intact.

## 1.0.0-alpha.54 (2026-12-18)

Phase 2 of the four-pillar plan: zero-bloat contract-graph retrieval, optional `bun:sqlite` hybrid search, and RLS-safe `pgvector` queries.

### Added

- **Contract-graph expansion (`fellow context --pack`)**: expands top-5 matches along 1-hop contract links (`entity ↔ migration ↔ policy ↔ test`, `page ↔ component`, `route ↔ module.ts`) alongside AST imports.
- **Optional hybrid embeddings (`fellow context --semantic`)**: caches Float32 vectors in `.fellow/embeddings.sqlite` via `bun:sqlite` only when `FELLOW_EMBEDDINGS_URL` is set, fusing BM25 + cosine rankings with Reciprocal Rank Fusion and falling back transparently to lexical search.
- **`vectorSearch()` / `buildVectorSearchSql()` (`@fellowframework/core/ai`)**: validates SQL identifiers, sets transaction-local `hnsw.iterative_scan = 'relaxed_order'` for `FORCE ROW LEVEL SECURITY`, and adds an outer `ORDER BY distance ASC` (defending against `pgvector/pgvector#1089`).

## 1.0.0-alpha.53 (2026-12-18)

Phase 1 of the four-pillar plan: streaming AI across server, Vue, and React, plus safe read-only SQL debugging for local agents.

### Added

- **Streaming AI (`@fellowframework/core/ai`)**: `agent.stream()`, SSE parsing in `openaiCompatibleProvider` (`include_usage: true`), pre-token failover (`429`/`5xx`/`404`/timeout), and `toSseResponse()` with Bun idle-timeout protection (`server.timeout(req, 0)`), `: ping` heartbeats, and immediate abort cleanup on client disconnect.
- **Vue & React `useAiStream`**: exported from `@fellowframework/vue/ai` and `@fellowframework/react/ai`, consuming POST SSE streams with automatic `x-csrf-token` support and `stop()` cancellation.
- **Safe read-only SQL debug (`fellow db:query` / MCP `fellow_db_query`)**: disabled in production (`NODE_ENV`/`FELLOW_ENV`), runs inside rolled-back `BEGIN READ ONLY` with `query.cancel()` timeout, forced `LIMIT` (default 50, max 200), sensitive-column masking + `redact()`, and `Array.from()` normalization for `Int32Array`/`Float32Array` (per `oven-sh/bun#51179`).

### Changed

- Updated `ADR 0043` and `cli.md` to accurately note that `integer[]`/`real[]` returning typed arrays on binary/prepared queries is intentional Bun wire-format behavior (`oven-sh/bun#51179`).

## 1.0.0-alpha.52 (2026-12-18)

Hardens `@fellowframework/core/ai` against the real-world failure modes surfaced in production AI SDKs.

### Fixed

- **Tool JSON Schema forwarding (`@fellowframework/core/ai`)**: `defineAgent` now passes `inputSchema: toJsonSchema(tool.input)` to providers instead of omitting it.
- **Concurrent approval replay protection (`@fellowframework/core/ai`)**: executing an approved `requiresApproval` / `destructive` tool claims an atomic tenant-scoped lock via `cache.add` (default 300 s; configurable with `approvalLockTtlSeconds` or `claimApproval`), rejecting concurrent replays with `409 ai.approval_already_used`.

### Added

- **404 model failover (`@fellowframework/core/ai`)**: provider failover chains now also fail over on HTTP `404` unavailable-model responses (`failoverOnNotFound`, default `true`).
- **Cost, raw usage & partial usage on errors (`@fellowframework/core/ai`)**: preserves `usage.cost` and `usage.raw` from providers, and wraps failed runs in `AiRunError` carrying `usage`, `steps`, `provider` and `model`.
- **Structured output (`@fellowframework/core/ai`)**: `agent.run(prompt, { output: schema })` parses JSON responses (stripping optional markdown code fences), validates them against the schema, and returns typed `result.data`.

## 1.0.0-alpha.51 (2026-12-18)

Five architectural bets to lead as an AI-agent-first enterprise framework on Bun 1.5, Nitro 3, TypeScript 7.1 and PostgreSQL 19 ([ADR 0045](packages/core/docs/adr/0045-five-bets-to-surpass-laravel-ai-first.md)).

### Added

- **Virtual change sandbox (`fellow simulate` / MCP `fellow_simulate`)**: validates single-file or multi-file proposed overlays in an isolated temp directory without mutating disk, returning `FW-*` diagnostics, approval predictions (including key-level `app.ts` diffing), optional type errors and affected tests in one JSON call.
- **Read-only query advisor (`fellow db:explain` / MCP `fellow_db_explain`)**: runs `EXPLAIN (FORMAT JSON)` inside a rolled-back `BEGIN READ ONLY` transaction with a `query.cancel()` timeout, warning on sequential scans with filters on `FORCE ROW LEVEL SECURITY` tables and non-`LEAKPROOF` functions.
- **Multi-tenant AI SDK (`@fellowframework/core/ai`)**: dependency-free `defineAgent`, `defineAiTool`, `createAiProvider`, and `openaiCompatibleProvider` with provider failover (`429`/`5xx`/timeouts), per-tenant token quotas (`fellow_quotas`), automatic redaction (`redact()` + `redactKeys`), hash-chained audit logs (`fellow_audit`), tool permissions, and human-approval gates on destructive tools.
- **Integrated operations queries & AI metrics**: `/__fellow/ops` now reports active non-idle PostgreSQL queries (`pg_stat_activity`) and per-tenant AI run/token totals from `fellow_audit`, paired with `fellow ops:queries` and `fellow ops:cancel <pid>`.

## 1.0.0-alpha.50 (2026-12-18)

Tighter AI-agent approval gating, fail-closed tenant execution for public routes, filtered OpenAPI contracts, and stable error codes in `useForm`.

### Added

- **`runAsServedTenant(tenantId, fn, { module?, identity? })`**: verifies the tenant is registered and not suspended (and that `module` is installed, active and entitled) before calling `runAsTenant()`. Fail-closed for public routes and jobs.
- **OpenAPI `include` / `exclude` filters**: `openapi: { include, exclude }` in `app.ts` and the exported `filterOpenApiDocument(doc, { include, exclude })` filter paths with `Bun.Glob` and prune unreferenced `components.schemas` transitively.
- **`form.errorCode` in Vue and React `useForm`**: exposes the stable `ApiError.code` (cleared on `clearErrors`, `reset`, and validation) so applications can localize generic errors by code instead of English message text.

### Fixed

- **Frozen approval snapshots (`task:evidence` / `fellow approve`)**: tasks already in `awaiting-approval` keep the approvals recorded in their own `evidence.json` (live-checked against `approvals.json`), so later edits from another branch or task do not reopen or pollute an older approval.
- **Key-level `auth.change` diffing for `app.ts`**: `task:new` records per-key hashes of `defineApp({ ... })`. Edits confined to `ssr`, `errorPage`, or `notFoundPage` no longer trigger `auth.change`; any security/unknown key change names the changed keys in the approval reason, and unparseable `app.ts` or older baselines fail closed.

## 1.0.0-alpha.49 (2026-12-18)

Bun 1.5 reliability improvements (`query.cancel()` timeouts, atomic Redis `increx`), parallel tests, and two fixes from real application use (OIDC tenant safety and Vue 3.6 Vapor HMR).

### Added

- **Database query timeouts with `query.cancel()`**: set `FELLOW_DB_QUERY_TIMEOUT_MS` (default `0`, disabled) to cancel timed-out SQL queries cleanly through Bun 1.5's `query.cancel()` without dropping the connection, returning HTTP 503 `db.timeout`. Readiness checks (`dbHealth()`) default to a 3 000 ms timeout so `/__fellow/ready` answers 503 instead of hanging when the database is stuck.
- **`fellow check --tests --parallel`**: passes `--parallel` to `bun test` for faster test runs.

### Changed

- **Atomic Redis rate limits**: `FELLOW_CACHE=redis` now uses Bun 1.5's `increx` (`INCREX ... BYINT 1 EX <ttl> ENX`) on Redis 8.8+ / Valkey 9.2+, and falls back once to an atomic single-round-trip Lua `EVAL` on older servers instead of two-step `INCR` + `EXPIRE`.

### Fixed

- **Security (`fellow make:auth --oidc`)**: the generated `mapOidcClaims()` now leaves `tenantId: null` instead of copying `claims.tenant_id` straight from token claims, with a comment explaining how to resolve tenants from a database mapping table.
- **Vue 3.6 Vapor HMR (`@fellowframework/build`)**: `compileSfc` now detects the `vapor` attribute in `<script setup vapor>` / `<template vapor>`, compiles inline in HMR mode when paired with a script, passes `vapor: true` to `compileTemplate`, and emits `__sfc__.__vapor = true`.

## 1.0.0-alpha.48 (2026-12-18)

Fellow uses more of Bun 1.5: its type checker by default and, as an option, its ahead-of-time compiler.

### Added

- **`fellow build --profile aot`** (experimental): an executable compiled to machine code ahead of time, in `.output/aot/`. On the example application it uses 60 MB after load instead of 97 MB and starts in 116 ms instead of 148 ms, with about 5% less throughput. It reads `.env`, and builds only for the platform it runs on (`--target` is refused). The default build is unchanged.
- **`fellow build --trim`** (experimental), with `--profile compiled` or `aot`: removes the Bun and Node.js APIs the application never calls. 155 MB becomes 86 MB (compiled) and 80 MB becomes 65 MB (aot).

### Changed

- **`fellow check` runs `bun check` again**, including with content mappers (`.astro`). On Bun 1.5 it reports the same errors as `tsc` 7.1.2 (12 planted errors, seven projects) and is faster: 329 ms instead of 439 ms on the example application. `FELLOW_TYPECHECKER=tsc` runs the application's `tsc`. `fellow inspect` and `fellow_types` still use the application's TypeScript 7.1. See [ADR 0044](packages/core/docs/adr/0044-bun-check-default-and-aot-profile.md).

### Fixed

- The line that anchors asset paths in an executable no longer uses `require`, which failed when compiled ahead of time.

## 1.0.0-alpha.47 (2026-12-18)

Bun 1.5, released today, is now the minimum. Run `bun upgrade`, then `fellow upgrade` and `bun install`.

### Breaking

- **Fellow requires Bun 1.5.0 or newer** (it was 1.4.4). `engines.bun` of every package and of new applications is `>=1.5.0`, and `fellow upgrade` raises it in an application. On an older Bun the CLI stops with `FW-ENV-009` (exit 3; `doctor`, `help` and `version` still run) and the server prints the reason and exits with code 1. See [ADR 0043](packages/core/docs/adr/0043-bun-1-5-minimum.md).

### Verified on Bun 1.5.0

- The whole suite, the example application, the three build profiles, server rendering (Vue and React), `fellow dev`, `LISTEN/NOTIFY`, and cache and real time on Redis, Valkey and KiviDB, with no code change.
- The compiled profile measured again: the deployment guide has the numbers of Bun 1.5.0.
- Ahead-of-time compilation (`bun compile`) measured on the stable release: 39% less memory and a 25% shorter startup, 4% less throughput, and limits (experimental, one platform, no `.env`) that keep it out of the defaults for now.

### Docs

- The deployment guide builds on `oven/bun:1.5-slim`.

## 1.0.0-alpha.46 (2026-12-18)

Fixes reported by an application built on Fellow. No new concepts.

### Fixes

- **Migration analysis:** `update` and `delete` inside the body of `create function` or `create procedure` no longer raise `FW-MIG-006` (that code runs later, with the tenant of the caller); a `do` block is still read. A trigger `before truncate` and `grant truncate` are no longer destructive statements; destructive statements inside function bodies still are. `FW-MIG-003` now says that RLS enabled in a loop is not seen.
- **The `auth.change` approval lists every change.** The reason was cut at six entries, so a task that changed more roles than that showed only some of them to the person approving.
- **`fellow migrate` and `fellow doctor` work with a role that cannot create tables.** `fellow_migrations` is created only when missing, so the application can run as a role with data privileges only.
- **`fellow check` sees a page that reaches server code through another file** (`FW-ARCH-004`): before, only `fellow build` refused it.
- **A page that answers 4xx in an Inertia visit renders the error page** instead of a JSON error in a modal.
- **The typed client sends `Idempotency-Key`** for routes declared `idempotent` (Vue and React): the same key on a retry, a new one after success or when the request changes. `idempotencyKey` in `api.call` sets it by hand.
- A route whose id does not belong to a registered module logs `route.module_unknown` instead of answering 404 in silence.

### Features

- `redactKeys` in `app.ts`: field names of the application (for example `senha`) redacted in logs, audit data and error details like the built-in English ones.
- `FW-PAGE-003` (warning): one page with `ssr: true` and no `ssr` in `app.ts` renders every page on the server.

## 1.0.0-alpha.45 (2026-12-17)

TypeScript 7.1 (stable since today) is the type checker, and agents now ask the compiler for types instead of reading
files. Run `fellow upgrade`, then `bun install`.

### Features

- **`fellow check` runs the application's TypeScript 7.1**, the native compiler, instead of `bun check`, which on Bun 1.4 accepts code that 7.1 refuses and does not read its new syntax. With an older TypeScript or none, `bun check` is used; `FELLOW_TYPECHECKER=bun|tsc` overrides. New applications depend on `typescript ^7.1.2` (it was `^5.9.0`), `fellow upgrade` raises it and `fellow doctor` reports it. Cost: about 0.12 s more per check.
- **`fellow inspect <file>`:** the resolved types of what a file exports, from the compiler: signatures, the shapes a route accepts and returns, what a schema produces, documentation and, with `--refs`, every place each symbol is used. `--json` like every command.
- **`fellow_types` in `fellow mcp`:** the compiler stays open for the session. A check of one file takes about 15 ms and an inspection about 27 ms (a new `fellow_check` takes about 410 ms). With `proposed`, it type checks contents that are not written yet and names what they would break in other files.
- **`.astro` files are type checked in new Astro sites**, through TypeScript 7.1's content mapper. Content mappers run with Bun, so a machine without Node.js works. See [ADR 0042](packages/core/docs/adr/0042-typescript-7-1-as-the-type-checker.md).

### Fixes

- `fellow check` no longer asks an Astro site for `src/fellow.gen.ts`, and runs `astro sync` first on a site that never ran it, instead of failing every page.
- `fellow check` runs the `tsc` of the installed `typescript` package, not whatever `node_modules/.bin/tsc` points at.
- `@fellowframework/vue`: a cast that TypeScript refuses once `.vue` files are typed.

### Not yet

- The inside of `.vue` files is still not type checked: `@vue/content-mapper` is an alpha that fails under Bun (`fellow docs vue`).

## 1.0.0-alpha.44 (2026-12-17)

Several processes no longer need a cache server: the PostgreSQL the application already has carries real-time channels, the shared
cache and the rate limits. Run `fellow migrate` after upgrading.

### Features

- **Real-time channels cross processes through PostgreSQL by default** (`LISTEN`/`NOTIFY`): a `broadcast` sent by a job in `fellow work`, or by another web instance, now reaches every subscribed browser with nothing to configure. Before, without a Redis server, it was silently lost. Messages of any size; after a dropped connection the open streams end so pages reload. `DATABASE_DIRECT_URL` is for databases behind a pooler in transaction mode.
- **`FELLOW_CACHE=postgres`:** cache and rate limits shared by several web processes, in an unlogged table of your own database (core migration `0010_cache`). The Stack Advisor proposes it for several instances, and a cache server only without a database. `postgresStore()` and `postgresTransport()` are exported. `FELLOW_CACHE=redis` keeps working.
- **Jobs start when they are dispatched** instead of at the next one-second poll (median wait in a local test: 759 ms before, 16 ms now). See [ADR 0041](packages/core/docs/adr/0041-postgresql-before-a-cache-server.md).
- **Redis, Valkey and KiviDB on equal terms:** `FELLOW_CACHE=redis` names the protocol. The documentation now names the three, whose tests pass, and the `docker-compose.yml` generated for a cache server uses Valkey.
- `fellow backup` leaves the contents of the cache table out.

### Fixes

- **A busy worker no longer sleeps with jobs waiting:** with every slot taken it slept the whole poll interval even when the jobs had finished, so short jobs ran at about `--concurrency` per second. 40 instant jobs with 4 slots: 9.1 s before, 0.11 s now.
- **`defineChannel` refuses a misplaced permission:** `access: { permission }` (the form of routes) and unknown options were ignored at run time, which left the channel open to every member of the tenant. They now fail when the channel is defined.
- **`fellow module:activate` works for modules with dependencies:** it refused them with "Activate the dependencies first" even when they were active. `module:deactivate` had the opposite flaw and did not see active dependents.
- `FELLOW_CACHE` and `FELLOW_BROADCAST` refuse unknown values instead of falling back to memory.

## 1.0.0-alpha.43 (2026-12-17)

### Fixes

- **Idempotency keys of jobs and workflows belong to a tenant:** they were unique per job or workflow name across the whole database, so when two tenants used the same key (`order:15`), the second `dispatch` was dropped as a duplicate and the second `startWorkflow` returned the first tenant's instance id. Keys are now stored with their tenant. No migration: keys stored by earlier versions still match within their own tenant.
- **An open event stream no longer holds the shutdown:** with one browser tab subscribed to a channel, `SIGTERM` took 5.5 s and cut the stream by force. The web process now ends the streams, and exits in about 10 ms when nothing else is running.
- The log of a failed request whose cause has an empty stack (such as a `TimeoutError`) now says what failed instead of an empty `cause`.

### Features

- **`defineApp({ server: { idleTimeout } })`:** seconds a request may stay silent before Bun closes it (10 to 255, or 0 for no limit). With Bun's default of 10 s, a slower route ended with no response at all. `fellow dev` cuts at the same point.
- **Clean shutdown of the web process**, on Nitro's `shutdown` and `close` hooks: streams end, open requests finish (up to `SERVER_SHUTDOWN_TIMEOUT` seconds, default 5), then the database, cache and broadcast connections close. `closeDb({ timeout })` is the new optional argument behind it. See `fellow docs deployment` and [ADR 0039](packages/core/docs/adr/0039-tenant-scoped-idempotency-and-server-lifecycle.md).

### CI

- A job runs the suite on Bun canary without blocking anything, to find what Bun 1.5 changes before it ships.

## 1.0.0-alpha.42 (2026-12-13)

### Documentation

- **MCP context cost, measured with a real agent:** a first small run of the agent benchmark (Claude Code headless, Sonnet and Haiku, `fellow mcp` on and off) shows that Claude Code defers MCP tool definitions: declaring the server raised its starting context by about 250 tokens, not the 4.4K `fellow agent:budget` measures, and agents with the server available called it once in six tasks, using the CLI for the rest. `fellow docs agents` and [ADR 0038](packages/core/docs/adr/0038-harness-independent-guarantees-and-measured-agent-context.md) now present the 4.4K as the cost in clients that load every tool upfront; `.mcp.json` stays in new applications until the full matrix runs. `fellow agent:budget` says the same in its MCP line.

### Benchmark

- `benchmarks/agent/run.ts --out <dir>` puts the task applications outside the repository, so an agent does not load the framework's own `CLAUDE.md`/`AGENTS.md`; the runner links `@types/*` into them so the type checker still finds `@types/bun`. The README shows an isolated Claude Code run with MCP on and off.

## 1.0.0-alpha.41 (2026-12-13)

### Fixes

- **`PreToolUse` hook reads commands with a shell reader instead of line-wide regular expressions:** the wider patterns of 1.0.0-alpha.40 let `grep -q x f && psql -c "DROP TABLE t"` and `git log; psql -c "TRUNCATE t"` through (a text-only command at the line start excused the whole line), and denied harmless commands: heredoc commit messages or files mentioning `npm install` or `node`, `git commit -m "... (pnpm and yarn)"`, `grep -c "npm install"`, `cat .fellow/approvals.json > /tmp/copy.json`, `bun --env-file=.env test > out.txt`. The new reader (`packages/cli/src/agent/shell.ts`) splits simple commands, respects quotes, keeps heredoc bodies as input, reads substitutions and `sh -c`/`bash -c`/`script -qc`/`su -c`/`eval` scripts, and skips wrappers (`sudo`, `env`, `timeout`, `nice`, `X=1`); each rule looks at the command a segment runs and at the paths it writes, and destructive SQL is judged per pipeline (`echo "DROP TABLE x" | psql` asks). It also catches forms alpha.40 missed: `bun run fellow approve`, `./node_modules/.bin/fellow approve`, `timeout 60 npm install`, `cd .fellow && echo {} > approvals.json`, and `Bun.write` to the approvals file in `bun -e`. A script file, an encoded command, a glob or a variable still passes, pinned as known limits ([ADR 0038](packages/core/docs/adr/0038-harness-independent-guarantees-and-measured-agent-context.md), amended).

## 1.0.0-alpha.40 (2026-12-13)

### Fixes

- **`PreToolUse` hook catches the shell forms of what it already refused:** it matched commands only at a line start or after `;`/`&`/`|` and checked protected paths only for file tools, so `echo '{}' > .fellow/approvals.json`, `sh -c 'npm install'`, `CI=1 npm install`, `(npm install)`, `script -qc "fellow approve ..."`, `TRUNCATE users`, `rm -fr .git` and `sed -i` on `.env` or an applied migration got through. It now recognises commands after wrappers (`sudo`, `env`, `exec`, ...), env assignments, subshells, substitutions and inside `sh -c`/`bash -c`/`script -qc`; treats shell writes (redirection, `tee`, `cp`, `mv`, `sed -i`, `rm`, `bun -e`) to `.fellow/approvals.json` (deny), `.env` and existing migrations (ask) like the file tools; and reads `rm` flags in any order. Reads, searches and commit messages stay ungated. A script file or an encoded command still passes, pinned as known limits: the hook is defense in depth, not a boundary ([ADR 0038](packages/core/docs/adr/0038-harness-independent-guarantees-and-measured-agent-context.md), amended).

### Tests

- The `fellow dev` and built-server tests in `@fellowframework/build` take a port the OS reports free instead of one derived from the process id, which could collide with another listener (`EADDRINUSE`).

## 1.0.0-alpha.39 (2026-12-13)

### Features

- **`fellow agent:budget`:** estimates the tokens a project puts in front of a coding agent before its first task, per assistant found (Claude Code, Antigravity, Codex, Qwen): what loads in every session (root instruction file with `@` includes, untriggered rules, skill and subagent descriptions) and what loads on demand, plus the `fellow mcp` tool definitions measured with a real `tools/list` (`--no-mcp` skips it). `--json` returns every file and its share. In a new `saas` app with every assistant, the 20 MCP tool definitions (~4.4K tokens) are most of the fixed context cost, against ~1K for the agent files; `fellow docs agents` now says that an agent with a shell loses nothing by calling the CLI with `--json`. Measurement only, never a failure, and not an MCP tool ([ADR 0038](packages/core/docs/adr/0038-harness-independent-guarantees-and-measured-agent-context.md)).
- **`FW-RUNTIME-001` (warning):** `fellow check` reports `package-lock.json`, `npm-shrinkwrap.json`, `yarn.lock` and `pnpm-lock.yaml` in a Bun-only application. The `PreToolUse` hook denies `npm`/`node` commands; agents in shell-only harnesses have no hook, so the validator reports what such commands leave. The validator now has 56 rules.

### Documentation

- **Guarantees without harness hooks ([ADR 0038](packages/core/docs/adr/0038-harness-independent-guarantees-and-measured-agent-context.md)):** an audit test pins which guarantees hold for a shell-only agent (destructive migrations need an approval bound to their content, `fellow approve` refuses a process without a terminal) and two known limits: an approval written into `.fellow/approvals.json`, or given through a pseudo-terminal the agent opens itself, counts. `fellow docs agents` recommends a container or VM for agents without hooks and reviewing `.fellow/approvals.json` in code review.

## 1.0.0-alpha.38 (2026-12-12)

### Dependencies

- **Nitro bumped to `3.0.261211-rc`:** updated the pinned Nitro 3 release candidate from `3.0.261103-rc` to `3.0.261211-rc` across `@fellowframework/build`, CLI scaffolds (`web`, `saas`, `api`, `module`), `examples/records`, `packages/core/manifest.json`, documentation (`getting-started.md`, `dependencies.md`, `upgrading.md`), and `README.md`.

## 1.0.0-alpha.37 (2026-12-10)

### Features

- **Pending approvals listing and faster `fellow approve` workflows:**
  - `fellow approve` (zero arguments, interactive TTY) scans active tasks (skipping already-complete tasks) and walks through each pending approval with `[y/N]` confirmation.
  - `fellow approve <task>` (e.g. `fellow approve 53`) resolves a unique task prefix, infers its pending approvals (`auth.change`, `migration.destructive`), and prompts `[y/N]` without repeating the action name.
  - `fellow approvals --pending`, `fellow approvals --all`, and read-only `fellow approve list [--pending]` list pending and/or recorded approvals (with `--json` support, allowed by the `PreToolUse` hook while mutating `fellow approve` stays denied for agents).
- **Clickable documentation links in `@fellowframework/ask` (`<fellow-ask>` & `searchTool`):**
  - `parseSections` extracts leading `Source: <url>` lines into `Section.url`, inherits GitHub/Astro-compatible `#heading-slug` anchors for `## <Title> — <Heading>` subsections (including ADRs whose titles contain ` — `), and rejects unsafe schemes (`javascript:`, `//`).
  - `<fellow-ask>` renders clickable `::part(source-link)` links in both fallback passages and on-device model citations, and dispatches a cancelable `fellow-ask-navigate` event with `{ url, title }`.
  - `searchTool` includes `Source: <url>` in returned Markdown sections when available.
- **Complete CLI command & option reference (`fellow docs cli` / `/docs/cli`):**
  - Expanded `packages/core/docs/cli.md` with every CLI command (all 105 commands plus `help` and `version`), full usage signatures, and every option description, synced via `scripts/sync-cli-docs.ts` (`bun run docs:cli`) and guarded by an automated completeness test.

### Fixes

- **Monotonic module cache invalidation:** keep module cache invalidation strictly monotonic when multiple invalidations happen within the same millisecond (`@fellowframework/core`).

## 1.0.0-alpha.36 (2026-12-09)

### Features

- **Routes, pages & middleware contract completions (ADR 0037):**
  - `defineRoute({ contentType })` writes raw string/`Uint8Array` responses (for `/sitemap.xml`, `/robots.txt`, XML/CSV/plain text) without JSON serialization and emits the exact media type in OpenAPI 3.2.1.
  - Non-API `GET`/`HEAD` routes returning `404` render the application's HTML 404 page (`errorPage`) when browsers send `Accept: text/html` (`409` + `X-Inertia-Location` on Inertia visits), keeping JSON for `/api/*` and JSON clients.
  - `definePage` now supports `redirect()` before props validation (including `409` + `X-Inertia-Location` for cross-origin Inertia redirects), per-page `ssr?: boolean` overrides (also detected automatically by `fellowNitro`), and deduplicates `<meta name>`, `<meta property>` and `<link rel="canonical">` tags in `document.head` / SSR `<Head>` against `index.html`.
  - `defineApp({ trailingSlash: 'ignore' | 'strip' | 'add' })` adds canonical 301 trailing-slash handling on `GET`/`HEAD` without touching `/`, non-GET methods or dotted filenames.
  - `MiddlewareContext` now exposes `params`, and `defineMiddleware(..., { phase: 'after-input' })` runs after access, tenant, CSRF and input validation with validated `params` and `input`.
- **Global module disable on public routes:** with `moduleActivation: true`, `fellow module:disable <id>`, `updating` (`503`) and `uninstalled` (`404`) states are now also enforced on `tenant: 'none'` public routes and pages (`assertModuleEnabled`).
- **New CLI generators & options:** `fellow make:migration <module> <name> [--global]` (also accepts `<module>.<name>`); `fellow make:page` accepts `--path /custom/:param` (inferring param schemas and test params) and `--component <module>/<Existing>` (reusing an existing component without overwriting it); `fellow retention:run --tenant <id|slug>` and `RetentionOptions.tenantIds` scope retention runs to specific tenants; `fellow task:new` accepts repeatable `--file <path>` (including directory prefixes like `.agents/skills/`) and test directories (`modules/<m>/tests`) matching `task:evidence`.
- **RLS data-migration warning (`FW-MIG-006`):** `fellow check` now warns when a SQL migration runs `UPDATE` or `DELETE` on an RLS-enforced table without `set_config('app.tenant_id', ...)`, explaining that migrations run without a tenant context and affect 0 rows under `FORCE ROW LEVEL SECURITY`.

### Fixes

- **PostgreSQL `0A000` cached-plan recovery on live `ADD COLUMN` migrations:** `sql`, `query` and outer `transaction` automatically retry PostgreSQL `0A000` (`cached plan must not change result type`) so running connection pools recover transparently after schema additions.
- **`TestApp` parity & tenant cleanup:** `TestApp.request()` now sorts routes using Nitro's `rou3` precedence (static > `:param` > `*` > `**` catch-all) regardless of file order; `app.createTenant()` tracks created test tenants and removes them automatically on `app.close()`.
- **`.env.test` precedence in `fellow test`:** `resolveTestEnv` lets `.env.test` override values Bun auto-loaded from `.env` into the CLI process while preserving explicit shell overrides.
- **`fellow upgrade` updates `.fellow/stack.json`:** keeps `.fellow/stack.json`'s `fellow` field aligned with the installed framework version.
- **`fellow make:schedule` error reporting & `task:check` predictions:** `make:schedule` now formats Bun import/resolve/aggregate errors with exact file/symbol details instead of opaque errors; `task:check` no longer over-predicts `auth.change` for ordinary route body/handler modifications without auth/access changes; cleaned up outdated comments in `flags.ts`.

## 1.0.0-alpha.35 (2026-12-09)

### Improvements

- **Simpler `[y/N]` interactive confirmation (`fellow approve` & `fellow registry:trust`):** interactive approval and publisher-key trust prompts now show the resolved target and ask `Approve? [y/N]: ` / `Trust this key? [y/N]: ` (default No — Enter, `n`, anything else or Ctrl+D cancels; `y` or `yes` confirms) instead of requiring the full target string or `"trust"` to be retyped. Both remain TTY-only (`FW-APPROVAL-002` in non-interactive, `--json` or MCP runs).

### Fixes

- **Canonical task target recording and prefix resolution (`fellow approve` & `resolveTask`):** passing a short task prefix (such as `0037` or `37`) to `fellow approve auth.change <target>` now displays and writes the canonical full task id to `.fellow/approvals.json` so `fellow task:evidence` matches it reliably. `resolveTask` now detects ambiguous prefixes and reports unknown/ambiguous task ids as `UsageError` (exit 2, `FW-CLI-001`) instead of falling through to `FW-CLI-070`.

## 1.0.0-alpha.34 (2026-12-09)

### Features

- **Pre-auth IP rate limiting and `userinfoBearer` abuse protection (ADR 0036):** `defineMiddleware` accepts `{ phase?: 'before-auth' | 'after-auth' }` and `rateLimit({ by: 'ip' })` runs in `before-auth` automatically so IP floods are rejected with `429 rate_limit.exceeded` before `resolveAuth` touches PostgreSQL or an external IdP. `userinfoBearer` adds `negativeCacheTtlSeconds` (default `15` s for `401`/`403`, never caching `5xx` or network errors), per-IP `failureLimit` (default `{ limit: 30, window: 60 }` on distinct invalid tokens, returning `429` with `Retry-After` without calling the IdP across application routes and `/__fellow/*` endpoints), and an optional `match` fast-path filter.
- **Built-in tenant-scoped service API keys (`apiKeyBearer` & `fellow_api_keys`):** core migration `0009_api_keys` adds `fellow_api_keys` (SHA-256 hashes only, excluded from `tenant:export`, pruned by daily retention). `@fellowframework/core` exports `createApiKey`, `listApiKeys`, `revokeApiKey`, `rotateApiKey`, `pruneApiKeys` (all scoped strictly to `useTenant()` and audited) and `apiKeyBearer()` (prefix fast-path `'flw_'`, instant revocation by default, throttled `last_used_at`). `createApiKey`, `rotateApiKey` and `apiKeyBearer` automatically trigger `fellow approve auth.change`.
- **Production OpenAPI 3.2.1 endpoint (`GET /__fellow/openapi.json`):** `fellowNitro` generates `#fellow/openapi` at build time (working in `.output/` and compiled binaries) and serves it at `/__fellow/openapi.json` when enabled via `defineApp({ openapi: true | { access?, title?, version?, servers? } })` (disabled by default → `404`; defaults to `access: 'authenticated'`). `createTestApp()` wires `/__fellow/openapi.json` and `/__fellow/knowledge.txt` in `app.request()`.
- **Declarative iframe embedding and cross-site session cookies:** `defineApp({ security: { frameAncestors, headers } })` configures `Content-Security-Policy: frame-ancestors` (omitting `x-frame-options` for explicit ancestor lists and validating against header injection at boot) while keeping `x-frame-options: SAMEORIGIN` by default; `defineApp({ session: { sameSite, partitioned, ttlSeconds } })` and `CookieOptions.partitioned` support `SameSite=None; Secure; Partitioned` (CHIPS) cookies consistently on `startSession` and `endSession`.
- **Factory-optional `make:isolation` and `checkIsolation({ module })`:** `fellow make:isolation <module>` now supports route-only modules without local factories by generating an `FW-ARCH-001`-compliant custom `seed(tenantId)` test; `IsolationOptions` adds `module?: string` and passes tenant A's UUID to `seed(tenantId)`.

## 1.0.0-alpha.33 (2026-12-09)

### Features

- **Separate `--template` from `--frontend` in `fellow new` and Stack Advisor (ADR 0035):** `--template` now selects one of five canonical application shapes (`web`, `saas`, `astro`, `api`, `module`), while `--frontend vue|react` chooses the Inertia v3 front end (default `vue`) for `web`, `saas` and `module`. This enables `fellow new app --template saas --frontend react` and `fellow new mod --template module --frontend react` with full React 19 scaffolding (`Login.tsx`, `moduleActivation: true`, PostgreSQL `.env.example`). `--template react` and `--template vue` remain accepted as shorthands for `--template web --frontend react|vue`, and conflicting or invalid combinations fail with exit 2. `quickstartCommands` also accepts an optional `frontend` parameter.
- **OpenAPI 3.2.1 (`fellow openapi`):** upgraded `buildOpenApi` to emit OpenAPI `3.2.1` ([spec](https://spec.openapis.org/oas/v3.2.1.html)) with native OpenAPI 3.2 top-level module `tags` (`name`, `summary`, `description`, `kind: "nav"`), omitting empty `parameters` and undefined `summary`, and emitting a bodyless `204` response (`No Content`).

### Fixes

- **`fellow dev` and `fellow registry:serve` exit 3 (`FW-ENV-007`) on bind/listen failures:** starting a server on an occupied port (`EADDRINUSE`), a privileged port (`EACCES` on `listen`) or an unavailable interface (`EADDRNOTAVAIL`) now reports an environment diagnostic (`FW-ENV-007`, exit 3) with a `--port`/`--host` suggestion instead of falling through to `FW-CLI-070` ("bug in Fellow"). Invalid `--port` values fail with exit 2 (`FW-CLI-001`), `fellow dev --json` writes `[fellow]` startup logs to stderr so stdout stays valid JSON, and `startDev` closes Nitro/server handles cleanly on boot failure.
- **`saas` + `auth: 'oidc'` scaffolding:** `renderAppTs` and `templateFiles` now honour `answers.auth === 'oidc'` on `saas` blueprints (emitting `loginPath: '/api/oidc/login'` and `modules/oidc` without `modules/accounts`), and `stack.ts` reads `answers.frontend` directly instead of inferring Vue vs React from `template`.
- Standardized front-end guides (`vue.md`, `react.md`, `astro.md`), package READMEs, `fellow-architect` skill and diagnostics reference (`FW-ENV-006`, `FW-ENV-007`, `FW-CLI-070`).

## 1.0.0-alpha.32 (2026-12-09)

### Features

- **External Bearer authenticators (`bearer` in `app.ts`):** `defineApp({ bearer })` accepts a `BearerAuthenticator` (or an array of them) tried in order alongside Fellow's built-in `FELLOW_SECRET` HS256 tokens, covering routes, pages, SSE channels (`/__fellow/events`), `/__fellow/knowledge.txt` and `/__fellow/ops` with full permission expansion, `tenant: 'required'`, RLS, `verifyTenant`, `moduleActivation`, auditing and CSRF exemption (ADR 0034).
- **`jwksBearer(options)` and `userinfoBearer(options)` in `@fellowframework/core`:** ready-made external Bearer authenticators for OIDC/OAuth2 asymmetric JWTs via JWKS (lazy OIDC discovery with outage recovery, `issuer`/`audience`/`exp`/`typ` checks, asymmetric-only algorithm allowlist) and opaque OIDC access tokens via `userinfo_endpoint` (same-origin discovery enforcement, SHA-256 keyed caching in `cache.global` without storing raw tokens, `503 auth.idp_unavailable` on provider failures).
- **Code-level `auth.change` approval detection:** `task:evidence` and `fellow approve` now inspect created and modified non-test source files for credential issuance and authentication boundaries (`signToken`, `startSession`, `createOidcClient`, `createEdgeAuth`, `jwksBearer`, `userinfoBearer`, `buildIdentity`, `definePolicy` and `signature: 'external'`), trace newly added or modified routes through local imports (symbol-aware across `public.ts`) to services calling `signToken`/`startSession`, and also catch `policies/**` files and `policy` contract changes.

### Fixes

- `app.call()` in `@fellowframework/core/testing` now runs `resolveAuth` whenever `identity` is omitted and `Authorization` or `Cookie` headers are provided (explicit `identity: null` still overrides).
- `fellow approve` now applies `withoutIgnored` to the task baseline so its approval digest always matches `task:evidence`.
- `FW-ROUTE-012` now points callers toward `bearer` in `app.ts` when authenticating external `Authorization: Bearer` tokens instead of `signature: 'external'`.

## 1.0.0-alpha.31 (2026-12-08)

### Features

- **`smtpChannel` sends to `Name <address>`** when the recipient passed to `notify` has a `name`, as hand-written channels often did. Nodemailer quotes or encodes the name (`"Silva, Ana" <ana@example.com>`), line breaks and runs of spaces in a stored name become one space, an empty name is left out, and delivery always goes to the address alone.

## 1.0.0-alpha.30 (2026-12-08)

### Features

- **Small changes get a complete plan in one command:** `fellow task:new "<request>" --module <id> --test "<test>"` (both repeatable) writes a plan that `task:check` accepts at once (the request is R1 and A1, the tests verify it, the modules are the scope), and `task:evidence` builds the same Evidence Report as for any task. Unknown modules and test files `fellow test` does not run are refused before anything is written. The MCP tool `fellow_task_new` takes `tests` and `modules` (ADR 0033).
- **`make:route --permission <existing>`** guards the new route with a permission the module already declares, checked against `module.ts`, which is left unchanged.
- **List and JSON fields:** `make:entity` and `make:resource` take `strings` (`text[]`), `uuids` (`uuid[]`) and `json` (`jsonb`, an object or array), in the migration, the schemas, factories, tests and the `--page` forms of Vue and React.
- **Mail fields:** a `MailMessage` takes `replyTo`, `from`, `headers` and `attachments` (a calendar invitation is an `.ics` attachment), sent by `smtpChannel`. Before any channel sees them they are checked (`checkMailMessage`): a line break in an address or header value, an invalid header name, or a header the message sets itself (`From`, `Reply-To`...) fails the channel instead of producing a garbled address. `MailMessage` and `MailAttachment` are exported, for channels of your own.
- **`storage.temporaryUrl(path, seconds, { cache: false })`:** `Cache-Control: no-store`, so a deleted or replaced file stops showing at the next view. The choice is signed; on S3 it gets a Fellow URL, since a presigned URL cannot carry it (ADR 0031, amended).
- **Smaller task baselines:** a digest per contract instead of its JSON (about 20 KB instead of 100 KB per task), with a note that the file is machine data. Older baselines keep working.

### Fixes

- `task:check` run after the generators of its own task warned that what the task added "already exists", and called a removal already done an element that does not exist (FW-TASK-005). It now judges the plan against the baseline taken at `task:new`.
- A `verifiedBy` entry naming a file that `fellow test` does not run (a script run by hand) passed `task:check` and then counted as not proven without a reason. `task:check` warns (FW-TASK-007) and the Evidence Report says why.
- `make:page records.ata` answered `Module "records.ata" does not exist. Run make:module`. It now explains that a page takes a component path and suggests `make:page records/Ata`.
- `testIdentity({ name })` dropped the name, so a route that shows `identity.name` could not be tested.
- `MailMessage` was not exported from `@fellowframework/core`.
- `storage.get` on S3 returned every file as `application/octet-stream`; the type now comes from the extension, as on the local disk.
- `fellow docs testing` said tests never need to clean the database; a test that calls `createTenant` leaves an active tenant that every `tenants: 'each'` schedule then serves. The page says so and how to avoid it.

## 1.0.0-alpha.29 (2026-12-08)

### Fixes

- **A schedule that could never queue its job is caught when it loads.** `make:job` writes a job that requires `{ id }`, and `make:schedule --job` wrote a schedule without `payload`, so every run sent `{}`: `dispatch()` refused it, the scheduler only logged `schedule.failed`, and `fellow check` passed. `defineSchedule` now parses the schedule's payload (`{}` when omitted) with the job's schema and throws `schedule.invalid_payload` naming the rejected fields, which `fellow check` reports as FW-LOAD-001 and which stops `fellow dev`, `fellow build` and `fellow work` until it is fixed. `make:schedule` checks the job before writing and refuses, with a usage error, a job whose payload rejects `{}` or whose file does not exist. **Read the upgrade notes:** an application with such a schedule no longer boots until it is fixed.

## 1.0.0-alpha.28 (2026-12-08)

### Features

- **Stored files reach the browser on every disk:** `storage.temporaryUrl(path, seconds, { download })` no longer throws `storage.unsupported` outside S3. On the local disk (the default) and any disk without its own URLs it returns `/__fellow/files/<key>?expires=&signature=`, an HMAC-SHA256 URL signed with `FELLOW_SECRET` (and still accepted under `FELLOW_SECRET_PREVIOUS` during a rotation) that Fellow serves in dev, `bun` builds, the compiled profile and test apps. Images, PDF, text, audio and video show inline; HTML, SVG and other types download. Every response is sandboxed (`Content-Security-Policy: …; sandbox`, `nosniff`, `no-referrer`), privately cached until the URL expires, and supports byte ranges. The expiry is rounded so a page rendered again gets the same URL and the browser cache hits. `download` names the file on S3 too. Routes stay JSON (ADR 0031).
- **Retention runs daily in `fellow work`:** the worker queues one `fellow.retention` job a day from 03:00 UTC (idempotent per UTC date, so many workers or an hourly `fellow work --once` run it exactly once). It applies module `retention` policies per tenant, `FELLOW_AUDIT_RETENTION_DAYS`, `FELLOW_OPERATIONS_RETENTION_DAYS` and now also prunes expired sessions. `retention: { hour }` in `app.ts` moves it, `retention: false` turns it off; `fellow schedule:list` and the operations dashboard show it (ADR 0032). **It deletes data on the first day after upgrading** if module policies were never run: see the upgrade notes.
- **`make:route --public [--limit 30]`:** writes a public route (`access: 'public'`, `tenant: 'none'`, `rateLimit` per IP) without adding a permission, and a test that proves anonymous access and the `429` after the limit.
- **`make:schedule --tenants each|none`:** `none` writes `tenants: 'none'` and a comment on how a maintenance job reaches tenant rows; the comment no longer says "for each active tenant" for it.
- **`--table <name>` on `make:entity` and `make:resource`:** names the table instead of `<module>_<English plural>` (the module prefix is added when missing; checked for snake_case and 63 characters). Later generators for that entity read the table from the entity file.

### Fixes

- `pruneSessions` said the scheduler ran it; nothing did. The daily retention does now.
- **`--json` and `fellow mcp` keep stdout clean:** application logs written while a command runs (a job's `log.info` during `fellow work --once --json`, for example) went to stdout and broke the single JSON object, or the MCP protocol. In those modes they go to stderr, still as JSON lines.
- `FELLOW_AUDIT_RETENTION_DAYS` and `FELLOW_OPERATIONS_RETENTION_DAYS` with a value that is not a whole number of days fail with `config.invalid` instead of being read as `NaN` (`0` keeps its meaning).

## 1.0.0-alpha.27 (2026-12-08)

### Fixes

- **`task:new` no longer repeats a task number:** the number was the count of tasks plus one, so with one missing (deleted, or present only on another branch) the new task took a number already in use. It is now the highest number in `.fellow/tasks/` plus one, as migrations are numbered, counting task directories left without a plan too.

## 1.0.0-alpha.26 (2026-12-08)

### Fixes

- **`make:page` tests pass with a login page:** the generated test expected `401` from an anonymous visit, but an application with `loginPath` in `app.ts` (every one that ran `fellow make:auth`) sends that visit to the login page with `409` and `X-Inertia-Location`. The test now reads `loginPath` when it runs and expects the redirect when one is set, `401` otherwise.

## 1.0.0-alpha.25 (2026-12-07)

### Performance

- **Fonts are no longer inlined into the stylesheet:** a font named by a relative `url()` in a `.css`, Sass file or Vue `<style>` is written to `public/_fellow/assets/<name>-<hash>.<ext>` instead of the `data:` URL Bun inlines small assets as. The render-blocking stylesheet stays small, and the browser fetches only the `unicode-range` subsets and the format it uses (ADR 0030).
- **Client files are cached for a year:** `/_fellow/*` (hashed scripts, stylesheets and fonts) is served with `Cache-Control: public, max-age=31536000, immutable`, so returning visitors stop revalidating them; a missing file is `404` with `no-store`.

### Fixes

- **`fellow dev` no longer serves secrets (security):** the dev module server sent any file inside the project, `.env` included, as raw bytes and as a JavaScript module. It now refuses dotfiles and dot-directories, `node_modules`, `storage`, build output, keys and certificates.
- **Relative `url()` in stylesheets works in `fellow dev`:** stylesheets reach the page as `<style>` elements, where a relative URL resolved against the page instead of the stylesheet, so fonts and images did not load in dev. They now point at the file on the dev server.

## 1.0.0-alpha.24 (2026-12-07)

### Fixes

- **Client IP behind proxies (security):** with `FELLOW_TRUST_PROXY`, `clientIp()` read the first `X-Forwarded-For` entry, which the client writes, so the IP rate limit could be bypassed and the audit IP forged. It now reads from the right, past the number of trusted proxies (`true` is one, a number is that many); other values fail `getEnv()` and `fellow doctor` (ADR 0029).
- **Real-time channels no longer drop every ~12 s:** the event stream pulse went from 15 s to 5 s, below Bun's 10-second idle timeout, so a quiet `/__fellow/events` connection stays open and nothing published is lost to a reconnect.
- **Root-relative URLs in stylesheets:** `url("/fonts/x.woff2")` and `@import "/theme.css"` are kept as written by `fellow build` (files in `public/`), as `fellow dev` serves them, instead of failing with `Could not resolve`.
- **Client build errors say where and why:** `FW-BUILD-001` lists each error as `file:line:column: reason` with the source line, also with `--json`, instead of only `Bundle failed`.
- **Deleting a channel in `fellow dev`:** adding or removing a channel, listener, job, workflow, schedule or module manifest restarts the server, as route files do, so a deleted channel no longer leaves every request answering 500 until `fellow dev` is restarted. A restart that fails (a server file saved empty, then filled in) is reported in the terminal and retried on the next save, and the file is read again instead of the broken module imported before.
- **`task:evidence` ignores build output:** the file snapshot skips `public/_fellow/` and, inside a git repository, everything `.gitignore` excludes; baselines of tasks opened with an older CLI are filtered the same way, so those files are not reported as deleted.

## 1.0.0-alpha.23 (2026-12-07)

### Fixes

- **`make:auth --oidc` fills `.env.example`:** the OIDC variables (`OIDC_ISSUER`, `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET`, `OIDC_REDIRECT_URI`) are appended when `.env.example` does not list them, the same ones `fellow new` writes for auth "oidc"; running it again changes nothing.
- **New pages in `fellow dev`:** adding or removing a page component (`.vue` / `.tsx` under a module's `pages/`) regenerates `src/fellow.gen.ts` and reloads the browser, so a page no route renders yet (such as the `errorPage` in `app.ts`) resolves without `fellow types` or a restart.
- **`fellow dev` stops with a tab open:** Ctrl+C and SIGTERM no longer hang while a browser keeps the HMR event stream open; the module server stops and active connections are dropped.
- **Open tabs reload after a route change:** adding or removing a route file restarts the server without waiting for open tabs (it used to wait up to 10 s), and each tab reloads when its event stream reconnects. A heartbeat keeps the stream from being dropped for idleness, so an idle tab never reloads on its own.

## 1.0.0-alpha.22 (2026-12-07)

### Fixes

- **`fellow doctor` validates module configuration:** every module with a `config.ts` (`defineConfig`) is checked with `check()` and reported as `config <module>`; a required variable left empty now fails the doctor (exit code 3) instead of passing as "valid" and failing later with `500 config.invalid`.
- **HTML not-found page:** a browser visit (GET/HEAD accepting `text/html`) to a URL that nothing handles gets the page shell with the error page and status `404`, in dev, `bun` builds and the compiled profile; an in-app link to it loads the URL in full (`409` + `X-Inertia-Location`); `/api/`, `/_fellow/`, `/__fellow/`, other methods and non-HTML clients keep the JSON error. New `errorPage: '<module>/<Page>'` in `app.ts` replaces the built-in `fellow/Error` for page errors and unknown URLs; it renders in the app layout with the anonymous shared props (ADR 0028).
- **Favicon in new projects:** `fellow new` writes `public/favicon.svg` and links it from every page template, so a new app no longer logs a `404` for `/favicon.ico`.
- **`fellow upgrade` never lowers a newer range:** `@fellowframework/*` ranges in `package.json` newer than the CLI (or not comparable) are left unchanged with `FW-UPG-003` instead of being rewritten to the CLI's range.
- **Repeated `--permission` / `--role`:** `fellow token` keeps every repeated value (joined with the comma-separated ones) instead of only the last.
- **Configuration in tests:** `createTestApp()` clears the cached `getEnv()` and every module's `defineConfig`, and `testing.md` documents `config.reset()` for variables changed after the app exists.
- **Compiled profile on Bun 1.4.5:** `fellow build --profile compiled` accepts a Nitro entry that opens with the `// @bun` pragma, which made it fail with `build.unsupported_output`.

## 1.0.0-alpha.21 (2026-12-07)

### Release

- Republished all `@fellowframework/*` packages cleanly at `1.0.0-alpha.21` (includes all fixes from `1.0.0-alpha.20`: OIDC empty secret & HTTPS reverse-proxy callback, real `404` on unknown paths and missing assets, localized `Welcome.vue`/`Welcome.tsx` screens, `errors.forbidden(code, message)`, worker-safe shared `Dockerfile`, clean `postgres-init.sql`, and updated `upgrading.md`).

## 1.0.0-alpha.20 (2026-12-07)

### Fixes & Polish

- **OIDC empty secret & `.env` handling:** `defineConfig()` (with new `.reset()` for tests) and `getEnv()` now treat empty string environment variables (`KEY=` in `.env`) as unset, fixing `500 config.invalid` when `OIDC_CLIENT_SECRET=` is left blank for public PKCE clients; generated `modules/oidc/tests/oidc.test.ts` assigns isolated test values explicitly and passes immediately after `cp .env.example .env`.
- **OIDC behind HTTPS reverse proxies:** `createOidcClient().exchange()` and `callback()` now reconstruct the callback URL from the canonical `options.redirectUri` plus incoming query parameters, preventing `http://` `redirect_uri` mismatches when TLS is terminated at a reverse proxy.
- **Real `404` on unknown paths & missing assets:** `@fellowframework/build` (`appNitroConfig`) now sets `renderer: false` so Nitro never serves the HTML shell with `200 OK` on unknown routes or missing `/_fellow/*` chunks.
- **Complete `--locale` support on `fellow new`:** `fellow new --locale pt-BR|es` now localizes both `Welcome.vue` and `Welcome.tsx` (in addition to `index.html`, `make:resource --page`, and `make:auth`).
- **`errors.forbidden` custom codes & cleanup:** `errors.forbidden(code, message)` now supports custom 403 error codes (matching `errors.notFound` and `errors.conflict`) while keeping `errors.forbidden(permission?)` backwards compatible; removed the trailing dangling comment in generated `docker/postgres-init.sql`; removed the shared-image `HEALTHCHECK` from the `deployment.md` Dockerfile (so `fellow work` worker containers are never marked `unhealthy`); added `@fellowframework/build` and React guidance to `upgrading.md`.

## 1.0.0-alpha.19 (2026-12-07)

### Security & Runtime Fixes

- **External signed webhooks (`signature: 'external'`):** public tenantless routes can declare `signature: 'external'` to bypass Bearer `Authorization` parsing, accept any `content-type` (while enforcing `maxBodyBytes` → `413`), receive `rawBody` plus an unconsumed `request` (`await request.text()`), and pass `FW-ROUTE-005`. Added `FW-ROUTE-012` requiring `access: 'public'` and `tenant: 'none'` on external-signature routes, and added RFC 6839 `+json` content-type support (`application/*+json`) across standard JSON routes.
- **OIDC `userinfo` enrichment & `exchange()`:** `createOidcClient()` now fetches `userinfo_endpoint` by default (`userinfo?: boolean`, default `true`), merges claims onto the verified ID token while preserving `sub`, exposes `exchange()` for access/refresh/ID tokens, and supports public PKCE clients without `clientSecret`.
- **Production source maps disabled by default:** `buildClient` / `fellow build` now default to `sourcemap: 'none'` in production so client source code is never published accidentally; pass `--sourcemap linked|external` to opt in.
- **Audit creation resource IDs:** `audit: true` now records `output.id` when `input.params.id` is absent (such as `POST` creation routes), and accepts `{ action?, resourceId? }` for custom ID extraction.
- **Test parity for `moduleActivation`:** `createTestApp()` now respects `app.ts`'s `moduleActivation: true` whenever a database is configured (catching missing activations or missing `core: true` before production), adds `app.activate(tenantId, ...modules)`, and updates `checkIsolation()` and `make:resource` tests accordingly.
- **Public real-time SSE channels:** `defineChannel({ access: 'public', authorize })` enables custom-authorized real-time SSE streams for unauthenticated visitors (returning `true` for global public broadcasts or `{ tenantId }` to bridge tenant-scoped `broadcast()` calls), plus `query` parameter support in `@fellowframework/react` (`useChannel`/`subscribeChannel`) and `@fellowframework/vue` (`subscribeChannel`).
- **`redirect()` helper:** exported `redirect(location, status?)` from `@fellowframework/core` for clean 3xx route redirects (`output: z.null()`).

### Dev Server, Generators & CLI

- **CSS-only npm packages in `fellow dev`:** `bundleDependencies()` detects bare imports resolving to `.css`/`.scss`/`.sass` (including nested `@import`), bundles them with `Bun.build`, and serves a browser `<style data-fellow-css="dep:...">` ESM injector instead of wrapping CSS as CommonJS.
- **Scoped `fellow dev` file watcher:** `isWatchedAppPath()` limits dev-server reloads to `modules/`, `src/`, `server/`, and root app/config files—ignoring `docs/`, `qa/`, `README.md`, tests, and generated `src/fellow.gen.ts`.
- **Fixed Docker Compose & `pgvector` out of the box:** generated `docker-compose.yml` mounts PostgreSQL 18+/19 data at `/var/lib/postgresql` (instead of `/var/lib/postgresql/data`), binds all local service ports to `127.0.0.1`, defaults to `pgvector/pgvector:pg19` (configurable via `--pgvector false` / `pgvector: false`), and installs `CREATE EXTENSION IF NOT EXISTS vector;` as superuser in `docker/postgres-init.sql`.
- **Working OIDC scaffold & generator:** `fellow make:auth --oidc` and `--stack` with `auth: 'oidc'` generate a complete `modules/oidc/` module (`config.ts`, `services/oidc.ts`, login/callback/logout/me routes, and tests), mark `OIDC_CLIENT_SECRET` optional in `.env.example`, and wire `loginPath: '/api/oidc/login'` in `app.ts`.
- **Smart `make:factory`, localized UI (`--locale`), React-aware help & `fellow token --role`:** `make:factory` infers fields from existing entity schemas when `--fields` is omitted; `fellow new`, `make:resource --page`, and `make:auth` support `--locale en|pt-BR|es`; CLI help reflects both Vue and React; `fellow token` accepts `--role`.

### Documentation

- Aligned `<fellow-ask>` default limit (`5`) across code and docs; documented tenant-aware `pgvector` HNSW scanning (`hnsw.iterative_scan` / partitioning) and superuser extension creation; added docs for `runJobs()`, `app.agent()`, `api.call()`, `redirect()`, multi-stage Bun container deployment, optional OIDC `clientSecret`, `FELLOW_SECRET` scope (bearer tokens, not sessions), and PostgreSQL 14+ compatibility (19 recommended).

## 1.0.0-alpha.18 (2026-12-07)

### Features & Fixes

- **Cross-lingual technical search in `@fellowframework/ask`:**
  - Added built-in cross-lingual query expansion (`DEFAULT_SYNONYMS` across Portuguese, Spanish, French, German, Italian, Russian, Chinese, Japanese, and Korean → English technical terms such as `versão`/`suportada` → `version requirements supported`, `banco`/`postgres` → `database postgresql`, `pgvector`/`vetor`/`embeddings` → `pgvector vector embeddings`) and `extraStopWords` so site-specific stop words no longer wipe out multilingual stop words.
  - Raised default `<fellow-ask>` / `createAsk` retrieval limit from 3 to 5 sections and synced `<fellow-ask>` input state when `ask(question)` is called programmatically.
- **Explicit supported versions & `pgvector` on PostgreSQL 19 documentation:**
  - Added `## Supported versions and requirements` and `## pgvector and AI-native vector search` (`pgvector/pgvector:pg19`, `CREATE EXTENSION IF NOT EXISTS vector`, tenant-isolated `vector(1536)` + forced RLS + HNSW index + parameterized `Bun.SQL` cosine similarity `<=>`) to `packages/core/docs/database.md`, plus version summaries in `getting-started.md` and `dependencies.md`.
- **Test isolation fix:** ensured `ops-dashboard.test.ts` resets cached `getEnv()` after temporarily unsetting `DATABASE_URL` so CI runs cleanly with PostgreSQL 19 enabled.

## 1.0.0-alpha.17 (2026-12-06)

### Features

- **5-layer AI-Agent-First architecture for Antigravity & Claude Code** ([ADR 0027](packages/core/docs/adr/0027-layered-agent-architecture.md)):
  - `fellow new` and `fellow agent:setup [--claude]` scaffold a complete layered customization layout alongside lean root instruction files: scoped modular rules (`.agents/rules/fellow-*.md` with Antigravity `always_on`/`glob`/`model_decision` frontmatter and `.claude/rules/fellow-*.md` with Claude Code `paths:` frontmatter), 8 progressive-disclosure skills with explicit negative triggers (adding `fellow-docs` and `fellow-security`), isolated least-privilege custom subagents (`fellow-verifier`, `fellow-security-auditor`, `fellow-docs-steward` for both `.agents/agents/` and `.claude/agents/`), and deterministic lifecycle hooks (`.agents/hooks.json` and `.claude/settings.json`).
  - **Deterministic lifecycle hook runtime (`fellow hook <pre-tool|stop|session-start> [--format auto|antigravity|claude]`):** enforces Bun-only (blocks `npm`/`npx`/`yarn`/`pnpm`/`node`), blocks agent self-approval (`fellow approve`), `.fellow/approvals.json` tampering, and raw private keys; escalates destructive migrations/git/SQL, `.env`, and edits to existing SQL migrations; and blocks agent completion on `Stop` when modified code, docs, or `.agents/`/`.claude/` configs have errors (with `continuationActive`/`stop_hook_active`/`executionNum` infinite-loop guards). Never exposed over MCP.
  - **Static customization validation (`fellow agent:check` & `fellow_agent_check` MCP tool, 20 MCP tools total):** adds diagnostics `FW-AGENT-001`..`FW-AGENT-006` (also integrated into `fellow check`, `fellow docs:check`, and `fellow upgrade`) validating rule frontmatter/triggers/quoted globs, 8 KB / 24 KB context budgets, flat `.agents/rules/` discovery, skill metadata, custom subagent tool allowlists, and `hooks.json` / `.claude/settings.json` schemas.
  - Fixed Antigravity inline include syntax in `renderInstructionFiles()` (`@[Project Instructions](<file>)` when `GEMINI.md` links to a non-`AGENTS.md` primary file).
- **Edge-safe OAuth (Google OIDC + GitHub OAuth 2.0 PKCE) & PostgreSQL 19 Comments** ([ADR 0026](packages/core/docs/adr/0026-edge-oauth-and-fellow-comments.md)):
  - New `@fellowframework/core/edge` entry point (pure Web Standards + Zod, zero `bun:*`/`node:*` imports): `createEdgeAuth` (PKCE `S256`, HMAC-SHA256 signed `HttpOnly; SameSite=Lax` cookies, `safeRedirectPath`, constant-time CSRF verification), `createCommentsHandler`, `COMMENTS_PG_SCHEMA`, and `createMemoryCommentStore`.
  - New PostgreSQL 19 store in `@fellowframework/core`: `createPostgresCommentStore()` and `ensureCommentsSchema()` using parameterized `Bun.SQL` with soft-delete (`deleted_at`).
  - New zero-dependency `<fellow-comments>` Web Component (`@fellowframework/ask/comments`) rendering all user content via `textContent` (zero XSS) with mounted-upgrade guard preventing duplicate initial fetches.
  - Added `noindexPrefixes?: string[]` to `@fellowframework/astro/headers` (`applyAgentHeaders`) emitting `X-Robots-Tag: noindex, nofollow`.
- **Compact JSON by default across CLI, MCP & WebMCP:**
  - `fellow ... --json` now outputs compact 1-line JSON by default (~45% fewer context tokens), matching `fellow mcp`, `createMcpEndpoint`, and WebMCP; added global `--pretty` flag for indented human inspection (blocked over MCP).
- **Zero-install semantic search roadmap** ([ADR 0025](packages/core/docs/adr/0025-zero-install-semantic-search-strategy.md)): documented deferred strategy for contract-graph expansion and built-in/on-device embeddings.
- **CI & dogfooding:** dogfooded the full `.agents/` and `.claude/` layers in the `fellow` repository itself and added `.github/workflows/ci.yml` with real `postgres:19-alpine` (`NOSUPERUSER NOBYPASSRLS`) + `postgresql-client-19` verification on every PR and push.

## 1.0.0-alpha.16 (2026-12-05)

### Features

- **Opt-in Server-Side Rendering (SSR) with client hydration for both React 19.3 and Vue 3** ([ADR 0024](packages/core/docs/adr/0024-ssr-hydration-multilingual-context-and-ops-dashboard.md)):
  - Zero Vite, zero Node.js, zero separate SSR daemon: enable `ssr: true` (or `{ enabled: true, strict: true }`) in
    `app.ts`, or export a custom `createFellowSsr(...)` renderer from `src/ssr.tsx` (`@fellowframework/react/ssr`) or
    `src/ssr.ts` (`@fellowframework/vue/ssr`).
  - `@fellowframework/build` compiles Vue 3 SFCs (`@vue/compiler-sfc` with `ssr: true`) and React 19 `.tsx` components
    directly into the Nitro 3 Bun server bundle (`#fellow/ssr`) with CSS stubbing for server imports.
  - `createFellowApp` automatically detects `data-server-rendered="true"` and hydrates via `hydrateRoot` (React 19) or
    `createSSRApp` (Vue 3); SSR errors log `page.ssr.fallback` and fall back gracefully to CSR unless `strict: true`.
- **11-language & 1-hop AST Context Engine + multilingual `<fellow-ask>`** ([ADR 0024](packages/core/docs/adr/0024-ssr-hydration-multilingual-context-and-ops-dashboard.md)):
  - Expanded `fellow context` (`CONTEXT_LANGUAGES`) and `@fellowframework/ask` (`LABELS` & Unicode tokenizer) to 11
    languages covering the world's largest economies: `en`, `zh`, `de`, `ja`, `hi`, `fr`, `ru`, `it`, `pt`, `ko`, `es`
    across 5 scripts (Latin with German `ß`, CJK Han/Hiragana/Katakana + `ー`, Hangul with particle stripping,
    Cyrillic with inflection matching, and Devanagari).
  - `fellow context --pack` now scans exported AST symbols and resolves 1-hop local imports via `Bun.Transpiler.scan()`
    so top-ranked routes pull their imported services and entities with traceable origin (`reason`, `symbols`), and
    indexes canonical instruction files (`AGENTS.md`, `CLAUDE.md`, `GEMINI.md`, `QWEN.md`).
- **Auth-protected Web Operations Dashboard (`/__fellow/ops` and `/__fellow/ops.json`)** ([ADR 0024](packages/core/docs/adr/0024-ssr-hydration-multilingual-context-and-ops-dashboard.md)):
  - Opt-in via `opsDashboard: true` (or `{ permission, hours }`) in `app.ts`. Disabled by default (`404`) and never
    public (`401` anonymous, `403` audited without permission, default `fellow.ops.view`), with strict CSP
    (`default-src 'none'; style-src 'unsafe-inline'`) and XSS-escaped HTML.
  - Displays runtime/PostgreSQL 19 RLS health, queue depths, live workers, dead jobs, workflows, schedules, recent
    error groups, installed modules and tenant audit hash-chain verification (metadata only, never secrets or payloads).
- **Automatic TypeScript 7.1 `contentMappers` support in `fellow check`:**
  - Detects `contentMappers` in `tsconfig.json` (e.g. `@astrojs/ts-content-mapper`, `@vue/content-mapper`) and invokes
    `bun --bun tsc --noEmit --runExternalCode --pretty false`; continues using native `bun check` otherwise.
- **Compact JSON over `fellow mcp` (~45% fewer tokens):**
  - `fellow mcp` now returns minified JSON in both `content[0].text` and `structuredContent`, nearly halving token
    consumption across all 19 MCP tools and doubling effective `FELLOW_MCP_MAX_CHARS` capacity while preserving
    human-readable `--json` formatting in the CLI.

### Documentation & Integrity

- Completed a full integrity audit across root `README.md`, `CITATION.cff`, all 7 package READMEs and `package.json`
  metadata, all 24 framework docs in `packages/core/docs/`, `manifest.json`, `upgrading.md`, all 6 official skills, and
  `FellowFramework/.github` community/security files — updating stale references to React 19, SSR, Operations
  Dashboard, 11 languages, 6 templates, 9 approval actions and 19 MCP tools.

## 1.0.0-alpha.15 (2026-12-05)

### Features

- **First-class `@fellowframework/react` Inertia v3 adapter** ([ADR 0023](packages/core/docs/adr/0023-react-inertia-native-typecheck-and-runtime-mcp.md)):
  - New package `@fellowframework/react` on top of `react@^19.3.1` and `@inertiajs/react@^3.11.0`, exporting
    `createFellowApp`, `createClient`, `ApiError`, `useForm`, `useQuery`, `usePagination`, `useAuth`, `useChannel`,
    `subscribeChannel`, `ErrorPage`, plus Inertia v3 primitives (`Head`, `Link`, `router`, `usePage`, `Deferred`,
    `WhenVisible`, `useHttp`, `usePoll`, `usePrefetch`, `useRemember`, `setLayoutProps`, `resetLayoutProps` — also
    re-exported from `@fellowframework/vue` for parity).
  - Full `.tsx` page discovery, `FW-PAGE-001` and `FW-ARCH-004` validation, automatic `src/fellow.gen.ts` generation,
    and automatic React `.tsx` generation in `fellow make:page`, `fellow make:resource --page`, `fellow make:auth` and
    `fellow new --template react`.
- **Native `bun check` type checking & `--affected` tests in `fellow check`:**
  - `fellow check` now runs Bun's built-in Go-based `bun check` (~26× faster than `tsc 5.9` on this monorepo, with
    automatic fallback to `tsc` via `FELLOW_TYPECHECKER=tsc`) and accepts `--tests --affected` (also exposed in
    `fellow_check`).
  - Added ambient `*.css`/`*.scss`/`*.sass` declarations to `src/env.d.ts` so every template is strict TypeScript 7 clean.
- **Live dev runtime telemetry & read-only PostgreSQL 19 schema/RLS introspection:**
  - `fellow dev` now tracks build, HMR, server and browser errors (credentials redacted) via `.fellow/dev-state.json`,
    `/_fellow/dev/@status` and `/_fellow/dev/@report`, exposed through `fellow dev:status` and `fellow_dev_status`.
  - New `fellow schema [--table <name>]` command and `fellow_schema` MCP tool inspect live PostgreSQL 19 tables,
    columns, indexes, foreign keys and row-level security policies read-only (metadata only, never application rows;
    19 MCP tools total).

## 1.0.0-alpha.14 (2026-12-05)

### Fixes

- **TSX automatic JSX runtime in `fellow dev` (`@fellowframework/build`):** `.tsx` and `.jsx` files now use a
  dedicated `Bun.Transpiler` configured with `autoImportJSX: true`, so `fellow dev` injects and pre-bundles
  `react/jsx-dev-runtime` automatically instead of emitting unbound `jsxDEV_*` calls in the browser.

### Changes

- **React 19.3 (`^19.3.1`) validated and set as default in the `react` template:** verified end-to-end in headless
  Chrome for both `fellow dev` and `fellow build` with `react@19.3.1`, `react-dom@19.3.1`, `@types/react@19.3.3`,
  `@types/react-dom@19.3.0`, `<ViewTransition>`, `<Fragment ref={...}>`, and shared Zod schemas from
  `@fellowframework/core/contracts`.

### Documentation

- Updated `fellow docs react`, `fellow docs pages`, `fellow docs getting-started`, ADR 0022 and the `fellow-architect`
  skill with verified React 19.3 details and `@inertiajs/react@^3.11.0` compatibility notes.

## 1.0.0-alpha.13 (2026-12-05)

### Features

- **Stack Advisor & Blueprint Engine** ([ADR 0022](packages/core/docs/adr/0022-stack-advisor-and-blueprints.md)):
  - New pure, browser/Worker-safe entry `@fellowframework/core/stack` exporting `stackQuestions`, `resolveStackAnswers`,
    `parseStackAnswers`, `planStack`, `renderStackAdr` and `renderInstructionFiles` with diagnostics `FW-STACK-001` through `FW-STACK-007`.
  - New CLI command `fellow stack` (interactive TTY wizard or `--json` for AI coding agents) and MCP tool `fellow_plan_stack`
    in `fellow mcp` (17 tools total). Detects an existing project's stack automatically and computes an incremental
    `StackEvolutionDiff` (packages, env vars, app changes, generator commands).
  - `fellow intel --json` now includes the detected active `stack` (reconciling `.fellow/stack.json` with files on disk and reporting drift).
  - `fellow new --stack <file-or-json>` materializes any validated blueprint: `.fellow/stack.json`, `docs/adr/0001-stack.md`,
    tailored `app.ts` and `.env.example`, and an RLS-safe `docker-compose.yml` (`postgres:19-alpine` with a `NOSUPERUSER NOBYPASSRLS`
    init script, plus optional Redis and MinIO).
- **New `astro`, `react` and `api` templates:**
  - `astro`: Astro site wired to `@fellowframework/astro`, `virtual:fellow`, docs collection, `/llms.txt` and optional `<fellow-ask>`.
  - `react`: Single-origin React 19 SPA compiled by `Bun.build` over Fellow's typed API (no Vite); `generateClientTypes` now
    emits pure zero-Vue `routes` and `Routes` in `src/fellow.gen.ts` for non-Vue front ends.
  - `api`: Headless typed API without Vue or `index.html`; `@fellowframework/build` skips client bundling and HMR cleanly when
    `index.html` is absent.
- **Lean, assistant-aware permanent instruction files (`CLAUDE.md`, `QWEN.md`, `AGENTS.md`, `GEMINI.md`):**
  - `fellow new` and `fellow stack` accept `--assistants claude,codex,qwen,gemini|all|none` and auto-detect the active coding
    assistant from the environment, emitting concise (<30 line), stack-specific instruction files built around progressive disclosure
    (`fellow intel`, `fellow context`, `fellow docs`, `fellow mcp`) and `@<file>` imports for multi-assistant teams.
  - New official skill `fellow-architect` guides AI coding agents through plain-language stack interviews and keeping instruction
    files aligned with current context-engineering practices.
- **Stack-aware `fellow doctor`:** exits `0` cleanly for no-database / public apps without `DATABASE_URL` or `FELLOW_SECRET`,
  validates Astro dependencies on Astro projects, and warns when stack-declared Redis or S3 variables are missing.

### Changes

- **PostgreSQL 19 default:** updated `FELLOW_MANIFEST.requirements.postgresql`, Stack Advisor defaults/messages, generated
  `docker-compose.yml` (`postgres:19-alpine`) and framework documentation to PostgreSQL 19.

### Documentation

- Added ADR 0022 and `fellow-architect` skill; updated `getting-started`, `cli`, `agents`, `diagnostics`, `database`, `pages`, `react` and `fellow-feature` skill.

## 1.0.0-alpha.12 (2026-12-04)

### Documentation

- Renamed `fellow docs pages` from "Pages and Vue" to "Pages", removed the duplicated Vue section and replaced it
  with a concise Front ends overview linking to `fellow docs vue`, `fellow docs astro` and `fellow docs react`.

## 1.0.0-alpha.11 (2026-12-04)

### Features

- **Framework manifest** ([ADR 0021](packages/core/docs/adr/0021-framework-manifest-and-astro-agent-routes.md)):
  `@fellowframework/core` ships `manifest.json` and exports `FELLOW_MANIFEST`, `quickstartCommands` and
  `explainExitCode` from `@fellowframework/core/manifest` (also re-exported from the root and `/contracts` entries).
  It carries version, release stage, packages, requirements, exit codes, templates, quickstart commands, `fellow mcp`
  tools, Architecture Validator rule count, approval actions and the `notYet` list; tests keep it synchronized with
  the CLI, MCP server and validator.
- **Generated Astro agent routes and `Link` headers** ([ADR 0021](packages/core/docs/adr/0021-framework-manifest-and-astro-agent-routes.md)):
  `fellow(options)` from `@fellowframework/astro` now exposes `manifest` and `fill(template, extra?)` alongside
  `version` in `virtual:fellow`, injects `/llms.txt`, `/llms-full.txt`, `<base>/[...slug].md`, `/docs.json` (now
  including `manifest`), `/sitemap.xml` and optional `/index.md` (without shadowing existing files in `src/pages/`),
  and adds Markdown `Link` header middleware plus static `_headers` generation (`headers: true`). The new edge-safe
  entry `@fellowframework/astro/headers` exports `agentLinkHeaders` and `applyAgentHeaders` for Cloudflare Workers and
  other edge runtimes.
- **Browser capability probe (`capabilities()`):** `@fellowframework/ask` exports `capabilities()` to probe WebMCP,
  `LanguageModel`, `Translator`, `Summarizer` and `LanguageDetector` with timeouts and safe fallbacks.
- **Typo-tolerant section search:** `createIndex` in `@fellowframework/ask` now tolerates typos, transpositions
  (Damerau-Levenshtein) and prefixes by default (`fuzzy: false` disables it), splits hyphenated sub-tokens and accepts
  either Markdown or `Section[]`.
- **`fellow docs:check [paths...]`:** accepts explicit Markdown, plain text and HTML files or directories so sites can
  verify commands, options, `FW-*` diagnostic ids and `@fellowframework/*` imports during their build.

### Documentation

- Updated `fellow docs astro`, `fellow docs knowledge` and `fellow docs cli`; added ADR 0021.

## 1.0.0-alpha.10 (2026-12-04)

### Features

- **Agent tools written once** ([ADR 0020](packages/core/docs/adr/0020-agent-tools-webmcp-and-mcp-endpoint.md)):
  `@fellowframework/ask` gains `defineTool` (a JSON Schema for the arguments and a `run` function), `registerTools`
  for WebMCP in the browser, and `searchTool` for a search over the sections of a text. `<fellow-ask>` and
  `registerSearchTool` are built on them.
- **`createMcpEndpoint`** from the new entry `@fellowframework/ask/mcp`: the same tools as an MCP server over
  Streamable HTTP, a `fetch` handler for Cloudflare Workers, Bun or Deno, on the official MCP TypeScript SDK v2.
  Stateless, with CORS; arguments are validated against each schema and object results also go out as
  `structuredContent`. https://fellow.run/mcp is built with it.

### Changes

- `@fellowframework/ask` depends on `@modelcontextprotocol/server`, used only by its `/mcp` entry; the element and
  the root entry still import nothing. The search tool asks for at least 2 characters.

### Documentation

- `fellow docs knowledge` shows the tools on a page and at `/mcp`; `fellow docs astro` and `fellow docs agents` point
  to it; `fellow docs dependencies` lists the SDK for `ask`.

## 1.0.0-alpha.9 (2026-12-04)

### Changes

- **`fellow mcp` on the official MCP TypeScript SDK v2** (`@modelcontextprotocol/server`, replacing
  `@modelcontextprotocol/sdk` 1.x). Clients of both SDK generations are tested against it.
- **Structured results:** every tool returns the CLI's JSON object also as `structuredContent` and declares its shape
  in `outputSchema` (`ok`, `command`, `exitCode`, then what the command returns), including truncated results,
  `FW-MCP-001` and failures before the CLI wrote its result.

### Documentation

- ADR 0019, `fellow docs routes` and the README: with SDK v2, MCP tools take any Standard Schema that emits JSON
  Schema; the SDK is built on Zod 4, so with Zod the CLI installs one schema library. `fellow docs dependencies`
  lists the new package and its license (Apache-2.0).

## 1.0.0-alpha.8 (2026-12-04)

### Features

- **`.mcp.json`:** new applications declare `fellow mcp` for MCP clients such as Claude Code; `fellow upgrade` adds
  the file to applications that have none and leaves an existing one alone.
- **Safer `fellow mcp`:** every tool call runs the CLI in its own process group and is stopped, with what it started,
  when it passes `FELLOW_MCP_TIMEOUT_MS` (default 10 minutes) or the client cancels it (`FW-MCP-001`). A result
  longer than `FELLOW_MCP_MAX_CHARS` (default 80000) becomes valid JSON with `truncated`, a `preview` and a `hint`.
  When the CLI fails before writing its result, the end of its output comes back, with credentials in URLs masked.
  Tool annotations now say which tools write files or the database.
- **`fellow intel --module <id>`**, and `module` in the `fellow_intel` tool, to map one module of a large application.
- **Public docs server:** the documentation is also served by a read-only MCP server at https://fellow.run/mcp
  (`fellow docs agents`).

### Changes

- After `--`, every CLI argument is positional, including `--json`, `--cwd` and `--help`. `fellow mcp` passes free
  text (queries, requests, ids) there, so it can never be read as an option.

### Documentation

- `fellow docs agents` lists the 16 MCP tools and what each one may change; `FW-MCP-001` is in `fellow docs
  diagnostics`.

## 1.0.0-alpha.7 (2026-12-04)

### Documentation

- **npm pages:** the READMEs of `core`, `cli`, `build`, `vue` and `astro` show real usage and answer common
  questions (Bun only, Zod or Standard Schema, tenants, templates, MCP, exit codes, rendering, other front ends), and
  every package README points to the CHANGELOG, its source folder and the issues.
- The `0.0.0-stage` placeholders left on npm by a staged-publishing test are deprecated.

## 1.0.0-alpha.6 (2026-12-04)

### Documentation

- **Why Zod stays the default:** ADR 0019 now gives the two reasons with their evidence. Performance: compiled Zod
  is within about 15% of ArkType in a Fellow route and the cheapest library for `tsc`, which `fellow check` runs on
  every agent iteration. Compatibility with AI tooling: adoption on npm, the MCP SDK's Zod schemas and native JSON
  Schema. The routes guide and the README link to it.
- **Front ends:** the README names the three front ends (Vue 3, Astro, React) and says what each one has today.
- **npm pages:** every package links to its folder in the repository and to the issue tracker (`repository`,
  `bugs`), and the `@fellowframework/ask` README answers common questions and points to the CHANGELOG.

## 1.0.0-alpha.5 (2026-12-04)

### Features

- **Schemas:** route and page contracts (`input.params`, `input.query`, `input.body`, route `output`) and
  `useForm` accept any [Standard Schema](https://standardschema.dev): Zod, ArkType, Valibot and others. Zod stays
  the default in generators, docs and skills. JSON Schema for OpenAPI, MCP and agent context comes from Zod or from
  the Standard JSON Schema extension (ArkType; Valibot through `@valibot/to-json-schema`). `validate`, `Schema`,
  `StandardSchemaV1`, `InferInput`, `InferOutput` and `ValidationIssue` are exported from `@fellowframework/core`
  ([ADR 0019](packages/core/docs/adr/0019-standard-schema-compiled-zod.md)).
- **Compiled Zod:** on the server, Zod schemas are compiled on their first use with `z.compile`, with the same
  results as the runtime parser: valid-input validation about 6× faster and a whole route about 33% faster in
  `benchmarks/schemas` (median of 5 rounds). `FELLOW_ZOD_COMPILE=0` or `setZodCompile(false)` turns it off.
- **Benchmark:** `bun benchmarks/schemas/run.ts` compares Zod, compiled Zod, ArkType and Valibot alone and through
  Fellow's pipeline: validation, routes, boot, browser bundle and type-check cost.

### Changes

- A route whose output violates its contract reports the validation issues as the cause of
  `contract.output_invalid`, instead of a ZodError.

### Tests

- The `examples/records` end-to-end test builds the `@fellowframework/ask` browser entry when it is missing.

## 1.0.0-alpha.4 (2026-12-03)

### Features

- **Knowledge:** an application says what it knows about itself, from `docs/` and from the contracts, in one
  Markdown format. `fellow knowledge` and the MCP tool `fellow_knowledge` give it to agents; `knowledge` in
  `defineApp` serves it at `/__fellow/knowledge.txt` behind the access you choose (`fellow docs knowledge`).
- **`@fellowframework/ask`:** `<fellow-ask>`, a custom element for any front end. It answers questions from that
  text on the user's device (the browser's built-in model, or the matching sections where there is none), offers
  the same search to browser agents through WebMCP, and translates pages with the Translator API. Ships compiled
  JavaScript.
- **build:** `fellow-*` tags in Vue templates are custom elements.

### Bug Fixes

- **astro:** the types of `virtual:fellow` are exported as `@fellowframework/astro/virtual`.

## 1.0.0-alpha.3 (2026-12-03)

### Features

- **`@fellowframework/astro`:** Astro integration. `fellowDocs()` is a content loader for the documentation of
  the installed `@fellowframework/core`, `fellowEndpoint()` serves a Fellow route from an Astro endpoint, and the
  integration adds `virtual:fellow` (the framework version). https://fellow.run is built with it and is the
  reference example (`fellow docs astro`).

## 1.0.0-alpha.2 (2026-12-03)

First release on npm.

### Breaking changes

- **Package scope:** the packages are now `@fellowframework/core`, `@fellowframework/vue`, `@fellowframework/build` and
  `@fellowframework/cli` (were `@fellow/*`, a scope the project does not own on npm). Replace the scope in
  `package.json` and in imports. The `fellow` command and the `fellow:` ranges do not change.

### Features

- **Pages readable without JavaScript:** `definePage({ document })` puts a title, head tags and body HTML in
  the first response, from the validated props. `escapeHtml` is exported for it.
- **Static export:** `fellow build --preset static` writes every public page as an HTML file into
  `.output/public` and follows their links, for documentation and landing pages on a static host.
- **Guides:** `fellow docs vue`, `fellow docs react` and `fellow docs astro` (what works today for each front
  end; only Vue is first-class).

### Distribution

- Published on npm under the `alpha` dist-tag, which `latest` follows until 1.0.0:
  `bunx @fellowframework/cli new my-app`.

## 1.0.0-alpha.1 (2026-12-03)

First pre-release of Fellow 1.0. Alpha: APIs, diagnostics and CLI output may still change before 1.0.0. See
`fellow docs versioning` for the road to 1.0.0.

### Features

- **Runtime and toolchain:** Bun and Nitro v3 only, no Vite and no Node.js process. `@fellow/build` builds the
  client with `Bun.build`, drives Nitro in-process and serves `fellow dev` with state-preserving HMR.
- **Contracts:** routes and pages declared with Zod schemas; typed client and pages map generated in
  `src/fellow.gen.ts`; JSON Schema and OpenAPI from the same contracts.
- **Application core:** sessions, CSRF, OIDC, permissions, pages over the Inertia protocol with Vue 3, cache,
  storage, notifications.
- **Data:** PostgreSQL through Bun.SQL, migrations owned by modules, row-level security per tenant.
- **Multi-tenancy:** tenant registry, audit hash chain, quotas, feature flags, retention and export.
- **Modules:** lifecycle, per-tenant activation, entitlements, signed packages, a module registry and lockfile.
- **Operations:** PostgreSQL queue, outbox events, durable workflows, cron, Server-Sent Events, OpenTelemetry,
  backups.
- **Agent-first CLI:** `fellow` with JSON output and stable diagnostic ids, `fellow check`, generators, task plans,
  evidence reports, approvals, an MCP server and skills.
- **Distribution:** `web`, `saas` and `module` templates, upgrade codemods, an experimental compiled profile.

### Requirements

- Bun >= 1.4.4, PostgreSQL 16, `nitro@3.0.261103-rc` (pinned).
