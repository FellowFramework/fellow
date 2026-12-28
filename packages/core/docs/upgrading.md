# Upgrading Fellow

Read the notes of every version you cross. An alpha may break between any two versions. From `1.0.0-beta.1` on nothing in
the public contract breaks, and what is new is marked *Preview* until the release candidate (`fellow docs versioning`);
from 1.0.0 on only major versions break. The CLI does the mechanical part:

```bash
# Vue projects (replace @fellowframework/vue with @fellowframework/react for React projects; omit both for API-only):
bun add @fellowframework/core@beta @fellowframework/vue@beta
bun add -d @fellowframework/build@beta @fellowframework/cli@beta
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
- `nitro` in `package.json`, raised to the version Fellow is tested with (a newer one is left alone);
- skills installed with `fellow skills:install`, so agents do not learn outdated commands;
- `.fellow/stack.json`'s recorded `fellow` version so stack metadata stays aligned with the installed framework;
- `.mcp.json`, created when the project has none, so MCP clients find `fellow mcp` (an existing one is left alone).

**What is new never turns itself on.** Both commands end with the checks and locks that a new project has on and this one does
not, each with what turns it on (`data.off` with `--json`). They are read from the files, and the list is empty in a new project:

```
A new project has these on, and this one does not
  - The linter inside `fellow check`: a promise that nobody waits for, a case that a `switch` forgot.
    → `fellow make:ci` writes its rules in `bunfig.toml`.
  - `fellow build` refuses code that gives more access than a person approved.
    → A person runs `fellow approve auth.change`: `fellow docs auth`, "Access a person approved".
```

Modules installed from a registry (listed in `fellow.lock.json`) are never rewritten: their publisher declares
compatibility. If one does not support the new version, `upgrade:check` reports FW-UPG-001; install a compatible
version (`fellow module:outdated`, `fellow module:install <id> --upgrade`) or wait for the publisher before
upgrading. Ranges that are not a simple caret (`>=0.5 <0.6`, `~0.6.1`) are reported too, to change by hand.

## 1.0.0-beta.22

Nothing to change in the code. When `fellow check` reports `FW-SQL-011`, `fellow fix --id FW-SQL-011` now writes one `NNNN_foreign_key_indexes.sql` migration per owning module with `create index if not exists`.

## 1.0.0-beta.21

Nothing to change in the code. `fellow check` may report one more warning (and stop under `--strict`):

- **FW-SQL-011** warns when a foreign key's referencing columns have no covering valid non-partial `btree` index (or single-column `hash` index), causing sequential scans on parent `DELETE`/`UPDATE`. Add the suggested index in a new migration, or answer intentional exceptions with `-- fellow:allow FW-SQL-011 <reason>`.
- **AI tool approvals with `witness`:** existing tools without `witness` keep working with `approvedTools` unchanged; tools that add `witness` require `approvedDigests: [pending.digest]` or `onApproval` and return `409 ai.approval_state_changed` when witnessed state changes before execution.

## 1.0.0-beta.20

Nothing to change in the code. `fellow check` may report more warnings (and stop under `--strict`):

- **FW-SECRET-001 now scans projects without git.** Fix or remove any secret it finds before committing.
- **FW-ROUTE-020** warns when a `tenant: 'required'` route declares `tenant_id` or `tenantId` in `input.body`. Take the tenant from `identity.tenantId`, or answer it with `// fellow:allow FW-ROUTE-020 <reason>`.
- **FW-ROUTE-021** warns when a JSON route `output` schema exposes credential fields (`password`, `password_hash`, `private_key`, etc.). Remove them from `output`, or answer them with `// fellow:allow FW-ROUTE-021 <reason>`.

## 1.0.0-beta.19

Nothing to change in the code. `fellow check` may say more than it said without a database, or with migrations that did not run:

- **FW-SQL-008 also reads the text of the migrations,** and with `--strict` it stops there too. `fellow fix --id FW-SQL-008` mends the ones that did not run yet in their own file, and writes new migrations for the others, as before.
- **The rules for Claude Code now teach references, views and PostgreSQL 19,** as those of the other agents did. `fellow agent:setup --claude --dry-run` shows what changes, and `--force` in its place writes it.

## 1.0.0-beta.18

Nothing to change in the code. What is new comes to an application that exists when you ask for it:

- **`fellow test --aot`** runs the tests as machine code, as production does. `fellow make:ci --force` writes the workflow again with it and with a job of `bun audit`, and adds to `bunfig.toml` the rule that a version of a package waits one day; the rest of that file stays. Without `--force` it changes nothing when the workflow is not the one it would write. If you edited the workflow, read the `git diff` and bring your lines back.
- **Copy the whole folder of the build.** Beside the executable there is now `server/stack-maps.json`, which turns an error of production into the file and the line of your project. Without it everything works, and errors say the lines of the build, as before. The groups of `fellow errors` begin again once, because the place of an error is part of what names a group.
- **`fellow fix` also writes the imports that are missing.** `--no-types` keeps it as it was.
- **Stricter options:** a new project has `erasableSyntaxOnly`, `noFallthroughCasesInSwitch` and `noImplicitOverride` in `tsconfig.json`. To have them in yours, add them: the framework compiles with all three.

## 1.0.0-beta.17

Nothing to change in the code, unless one of these is yours:

- **A `server.ts` in the folder of the project does not run any more.** Nitro took it for the entry of the server, and it answered every URL that had no route, without sign-in or tenant. Write those routes in a module. A `nitro.config.ts` still works, and `fellow check` points it out (FW-ARCH-006): with `--strict` it stops, until the file says why it is there.
- **`Cache-Control: private, no-cache`** goes out with what is not public, when the route says nothing. If a CDN kept such an answer on purpose, say it in the route: `setResponseHeader('cache-control', …)`.
- **`public/` of the build has three files more for each script and style** (`.br`, `.gz`, `.zst`). A proxy that compresses goes on working.

## 1.0.0-beta.16

**PostgreSQL 19 or newer is needed now** ([ADR 0063](adr/0063-postgresql-19-and-newer.md)). `select version()` says which one you have. On 19, there is nothing to change in the code.

- **From an older one,** make a copy (`fellow backup`), and move the database before the application: `pg_upgrade`, or `pg_dump` and restore into a new server. The version of Fellow you have now works on 19, so the two steps do not need the same hour. After `pg_upgrade`, the release notes of PostgreSQL
  recommend rebuilding the indexes of text search and `pg_trgm` in databases whose locale is of ICU or built in. A `delete` refused by `on delete restrict` now has the code `23001`, and not `23503`: look for it in your code.
- **`fellow check` has three warnings more:** a reference that may point to another tenant (FW-SQL-008), a view that shows the rows of everybody (FW-SQL-009), a constraint that does not hold (FW-SQL-010). With `--strict` they stop. **Look at the first one also without `--strict`:** with `on delete cascade`, one tenant can
  delete rows of another. `fellow fix --id FW-SQL-008` writes the migrations. They lock the tables while they run, and stop at a row that already points to another tenant: decide what to do with it, and run `fellow migrate` again.
- **A pending migration that takes row-level security off a table** and does not put it back needs `--allow-destructive`, and an approval in the evidence of a task.
- **A migration no longer waits for a table for as long as it takes.** After 12 tries of 5 seconds it fails, and nothing of it was applied. The log says which transaction is the oldest.
- New entities have `uuidv7()` ids. The ones you have stay as they are, and both kinds live in the same column.
- `fellow backup` writes the description of the copy (`….json`) so that only its owner reads it, like the copy.

## 1.0.0-beta.15

Nothing to change in the code. What to look at:

- **Vue components with an ordinary `<script>`** (Options API or `defineComponent`) now have their template in the build and on the server. They came out empty. In a component without `<script setup>`, a `v-else` on its own, a `v-for`
  without a name or a `v-model` on something that is no input stops the build, as in the others. They were ignored.
- **The logs hide the credentials of an address of any scheme,** also without a user (`redis://:…@host`) or without a password (`https://<token>@host`). A log that is read by a program may have `[redacted]` where the text was. If the old logs left the server with such an address, change that password.
- **A prop whose type is imported and has a `boolean` in it** (`open?: Flag`, with `export type Flag = boolean` in another file) is now declared as boolean in production, as one written in the component always was: absent, it is `false` and not
  `undefined`, and `<Card open>` is `true` and not `''`. Where `undefined` means something else, say it: `withDefaults(defineProps<Props>(), { open: undefined })`.
- **`fellow check` has three warnings more:** a component the build refuses (FW-PAGE-005), two files that only upper and lower case tell apart (FW-ARCH-005), a migration with only comments (FW-MIG-007). With `--strict` they stop.
- **`fellow test` and `fellow check --tests` end with 3, and not with 1,** when the tests could not start because a variable is not set. A script that tells one code from the other now takes it for the environment, which it is.
- `fellow migrate --json` has `empty`, the migrations with only comments that were left out, and in `fellow migrate:status` their `status` is `empty`. One that an earlier version recorded stays `applied`, and what is recorded is not
  written again: put the statement in a new migration. The empty file stays with the reason (`-- fellow:allow FW-MIG-007 …`), or is deleted after `fellow migrate` ran once in each database with this version.
- **To put in the place of what you wrote by hand,** when you touch it: `lock()` for `pg_advisory_xact_lock`, `fellow queue:dispatch` and `fellow schedule:run` for a script that queues a job, `fellow module:activate <id> --all-tenants`,
  `setResponseHeader()`. The keys of `lock()` are its own: change every place that uses the same lock at once.

## 1.0.0-beta.14

Nothing to change in the code.

- **To have what an agent leaves checked before its turn ends,** run `fellow agent:setup --gate` (`fellow docs agents`, "Before an agent ends"). New projects have it. In yours nothing changes until
  you do, and `fellow upgrade` lists it among what is off. The tests of the application then run on the computer of who works with the agent: see that its test database is there.
- **`fellow new --template api` makes an API with PostgreSQL, API keys and limits.** A script that counted on one without a database asks for it: `--stack '{"kind":"api","database":"none"}'`.
- **To make API keys from the terminal** in an application that has `apiKeyBearer()`, nothing is needed: `fellow apikey:create` (`fellow docs auth`, "Service API keys"). In production a person confirms.
- **The OpenAPI document changes in an application with keys or limits.** With `apiKeyBearer()` the bearer is no longer `bearerFormat: JWT`, and a route that `rateLimit()` covers has a 429 response. Who generates a client from the
  document has one more answer in its types.
- **The logs hide password hashes and Fellow's keys (`flw_…`) under any name.** A log that is read by a program may have `[redacted]` where the text was.
- **`--affected` runs also the tests of no module** (`tests/`, `src/`) when something outside the modules changed, such as `app.ts`. It ran those of every module and left these out. What changes in a folder that begins with a dot,
  such as `.fellow/`, no longer makes every test run.

## 1.0.0-beta.13

Nothing to change in the code.

- **`fellow doctor` ends with 0 in two cases where it ended with 3:** a database with nothing in it yet, and `FELLOW_SECRET` missing outside production. On a server, have `NODE_ENV=production` where it
  runs (`fellow docs deployment`): there the missing secret is still an error.
- **`fellow dev` writes `.fellow/local/dev-secret` when `FELLOW_SECRET` is empty.** The folder has a `.gitignore` of its own, so the file stays out of git without a change in yours.
- **`fellow make:resource` creates a module that does not exist,** where it ended with 2. A script that counted on the refusal looks at `fellow intel` first.
- **A role may now open the operations dashboard** without a permission of your own: `permissions: ['fellow.ops.view']` in any module (`fellow docs operations`, "Web Operations Dashboard").

## 1.0.0-beta.11

Nothing to change in the code.

- **Look at the end of `fellow upgrade`:** it says which checks and locks of a new project are off in this one.
- **An application made with the template `api`, or `web` for React, before this version** may have routes with `atomic: true` and no `atomicAudit: true` in `app.ts`.
  Their audit rows are then written apart from the change. Add the option.
- **`fellow make:ci` wrote a rule that accuses right code.** Code that takes control characters out of what a person sent names them: add `"no-control-regex" = "off"` to
  `[lint.rules]` in `bunfig.toml`.

## 1.0.0-beta.10

Nothing to change in the code. What follows is for who wants the locks of a new project ([ADR 0058](adr/0058-locks-that-hold-while-the-application-runs.md)); each one stands alone.

- **A role that is taken away, gone at the next request:** `session: { current }` in `app.ts` (`fellow docs auth`, "A role that is taken away"). It is one more query on every request.
- **API keys that enter only by their permissions:** `apiKeyBearer({ permissionsOnly: true })`. FW-ROUTE-017 (warning) says which routes and channels a key enters today without one. Look at who uses them
  before turning it on: a call that worked is answered with 403.
- **A change and its record together:** `atomicAudit: true` in `app.ts`, and `atomic: true` in the routes that FW-ROUTE-018 (warning) names. A failure to record then undoes the change, and the
  caller gets the error. Not in a handler that waits for another service.
- **Two database roles:** `fellow docs deployment`, "Two roles". The database changes owner once, with the application stopped. Set `FELLOW_AUDIT_RETENTION_DAYS`, if you use it, where `fellow migrate` runs too.
- **The limit of the sign-in by account:** in `session.create.ts`, `[rateLimit({ limit: 60, window: 60, by: 'ip' }), rateLimit({ limit: 5, window: 60, by: ['ip', 'body.email'] })]`.
- **`fellow build` asks for an approval** when `session.current` or `permissionsOnly` is turned on in an application with `approvals: ['auth.change']`: they say who may do what, and so does each function that `current` runs.
- **An open real-time stream ends within a minute** of the session, the key or the token it was opened with. The browser asks for it again by itself, and is answered as any request would be. A `bearer` function of yours is called once a minute for each open stream.
- **`identity.signIn` is new.** A test that compares a whole identity (`toEqual`) has one more field to expect.
- **With `approvals: ['auth.change']`, channels with `access: 'public'` are asked about once:** the approval had them as channels of the tenant.

## 1.0.0-beta.9

Nothing to change in the code.

- **To have `.vue` files checked,** follow the three steps of `fellow docs vue`, "Type checking". Expect true errors the first time: a name that no longer exists, a prop the page never
  sends, a number that may be empty.
- **FW-PAGE-004 (warning)** compares each page with its component. React pages are compared without doing anything; Vue pages once the mapper is on.
- **To have the types of the browser say that a date is text,** declare `datesAsText` in `app.ts` (`fellow docs pages`, "The page and its component"). Then replace `Date` by `string`, or a type `T` of the
  server by `AsJson<T>`, in what the components ask for.
- **To have a misspelt field of a form refused,** declare `strictForms` in the same place. `form.data` then has the fields of the route's body, and the ones the form starts from: put there the fields that are only
  of the page. One handler for all the inputs becomes `form.setData((previous) => ({ ...previous, [event.target.name]: event.target.value }))`.
- **With SSR the component gets a date as text on the server too,** as it always did in the browser. `new Date(props.at)` works with both; a component that called a method of `Date` directly
  worked on the server and failed in the browser.
- **A field that started as `null` and was cleared is sent as `null`,** and not as an empty text.

## 1.0.0-beta.8

Nothing to change in the code. `fellow build` refuses what it built before and answered 500 to every call: a route without `id` or `handler`, a page without `props`.
It also refuses `access: { permission: ['a.b.c'] }`, a list that TypeScript already refused: the server let in only who had every permission (`*`). Write one permission.

- **`fellow check` may say more,** about mistakes that compile ([ADR 0056](adr/0056-mistakes-that-compile.md)). They are warnings: they fail only a check with
  `--strict`. Fix them, or answer in the code the ones that are right (`fellow docs diagnostics`, "A warning about code that is right").
- **To have what a new project has,** run `fellow make:ci` (the workflow of GitHub Actions and the rules of `bun lint`), `bun add -d fast-check`, `fellow make:contracts <module>`
  for each module, and make the script `check` of `package.json` `fellow check --strict --tests`.
- **More names are hidden:** `senha`, `segredo`, `contraseña`, `chave_api`, `clave_privada` and the like, wherever `password` was: logs, audit rows, error details, and what a tool gives to
  an AI agent. If an agent needs a field with one of these names, give it another name in the answer of the tool. `redactKeys` adds the names of your application, and
  `senha` and `segredo` no longer need it. A value that is only true or false is shown now, and so are words that only have the letters of a secret (`secretary`, `passenger`),
  unless `redactKeys` has the name.
- **A comment in a migration that ran can change.** The first `fellow migrate` keeps what each one does apart from its comments, in the new column `statements` of `fellow_migrations`. The version
  before this one goes on working with the same database.
- **The generated client is started with `void createFellowApp(...)`** in new projects, because the linter asks who waits for it. The old line works the same.
- **The Evidence Report counts what `fellow check` counts:** the linter, written secrets and the instructions of agents too. A project with an error in one of them had a complete
  report and a check that failed.

## 1.0.0-beta.7

Nothing to change in the code.

- **`fellow context` finds other files, and more of the right ones** ([ADR 0055](adr/0055-context-from-the-content.md)). A script that reads `--pack --json` has the same fields. A file now
  comes once, with the places that matter: `source.ranges` has the lines of each, `source.lines` goes from the first to the last, and each place in `content` begins with
  `@@ <line>`. Tests, documentation and the instructions of the project are no longer among the `entries`: the first two are named in `omitted`.
- **Ask for the pack without `--json`** when an agent reads it: the same tokens carry about 17% more code.

## 1.0.0-beta.6

Nothing to change in the code.

- **Run `fellow upgrade`** in a project with `.claude/`. The hooks failed when the agent was in another folder, and nothing was guarded:
  they now go to the root first. It changes the lines Fellow wrote in `.claude/settings.json` and keeps yours. `fellow agent:check` says
  when a project still has the old ones (FW-AGENT-007).
- **To have a person approve who may do what,** run `fellow approve auth.change` in a terminal, commit `.fellow/access.json` and
  `.fellow/approvals.json`, and add `approvals: ['auth.change']` to `app.ts`. `fellow build` then refuses more access than that
  (`fellow docs auth`, "Access a person approved"). An image has to get the two files: see the `.dockerignore` in `fellow docs deployment`.
- **To have a person approve each deploy,** say the command in `operations.deploy.run` and run `fellow deploy`.
- **The hook asks more.** An agent that runs `docker push`, `wrangler deploy`, `gh secret set` or prints `.env` now needs a person to confirm, and
  is refused in a session with nobody. A pipeline without hooks is not affected.
- **`fellow token` does not run with `FELLOW_ENV=production`,** as it already did not with `NODE_ENV=production`.

## 1.0.0-beta.5

Nothing to change in the code.

- **To have copies, alerts or a ceiling on AI,** declare `operations` in `app.ts` (`fellow docs operations`, "Operations in
  app.ts"). Without it nothing changes. For `alerts`, have a worker of this version in production: `fellow doctor` fails when
  none has looked at their conditions three hours after `fellow migrate`.
- **A cron that already calls `fellow backup`** can call `fellow backup --due`, which verifies each copy and deletes the old ones.
  It starts its own count: what was made before is neither counted nor deleted.
- **`fellow restore` writes in the database of `DATABASE_URL`, with the role in it,** which has to be the one that runs
  `fellow migrate` and owns the tables. Earlier versions wrote in the one of `FELLOW_BACKUP_DATABASE_URL` when it was set.
  After a restore made by them the tables belong to the role of the copies: `reassign owned by records_backup to records;`
  gives them back.
- **Approve a restore again.** The approval is now for one copy, one database and one time, and the ones given before do not
  count.
- **`DATABASE_DIRECT_URL` has to lead to the database of `DATABASE_URL`.** `fellow doctor` now fails when it does not, and
  `fellow restore` also refuses one that enters with another role.
- **An image that runs `fellow approve` or destructive migrations** needs `.fellow/`, which its user may write in: the
  `Dockerfile` in `fellow docs deployment` has the two lines.
- **`fellow_workers` keeps the worker that stopped,** until another one starts. A query of yours that counts live workers
  needs `stopped_at is null`.

## 1.0.0-beta.4

Nothing to change in the code.

- **`fellow migrate` creates three functions** in the database of the application, `fellow_fold`, `fellow_search_text` and
  `fellow_words`. They need no extension. A database whose encoding is not UTF8 goes without them, and only the search needs
  them.
- **To replace a search written by hand,** run `fellow make:search <module>.<entity> --fields ...` (`fellow docs database`,
  Search). It writes new files and does not touch your queries. The migration rewrites the table: on a large one, run it at
  a quiet hour. If your lists read `select *`, name the columns.
- **A job that stops its worker every time is given up,** after its attempts and one more. It was taken over again without
  end. `fellow doctor` counts it among the dead jobs, and `fellow queue:retry <id>` gives it new attempts.
- **A workflow with a `timeout` now undoes its steps when it passes it,** and wakes up for that. The ones that were already
  waiting do so at their next signal or wake-up.
- **A step that never returns now holds its workflow for as long as its process lives.** It was begun again next to itself
  every five minutes. Give what a step waits for a limit (`fellow docs operations`, Workflows).
- **While workers of the version before still run,** a workflow that fails for good may end as `cancelled`, without its error,
  when one of them finishes it. What it did is undone in both.
- **Look at the jobs that send or fetch.** With the default, five attempts are over in about a minute. `work: 'delivery'` goes
  on for an hour (`fellow docs operations`).

## 1.0.0-beta.3

Nothing to change in the code.

- **NUL characters now answer 422.** A text with `\u0000`, or half of a surrogate pair in a `jsonb`, that PostgreSQL refused
  answered 500. The answer now names the field. A route that accepts them and does not store them is not affected.
- **To check your contracts,** run `bun add -d fast-check` and `fellow make:contracts <module>` for each module
  (`fellow docs testing`). Expect it to find something the first time.
- **New resources differ from the ones you have,** and existing files are not touched. The id has a type of its own
  (`fellow docs conventions`), `int` fields accept what the column holds (`z.int32()`), and `string` fields drop the spaces
  at both ends, so a blank is refused. `fellow make:resource` over an entity made by an earlier version reports a
  conflict and writes nothing. With `--force` it replaces the file, so commit yours first.

## 1.0.0-beta.2

Nothing to change in the code. `fellow check` finds more, so read what it says the first time:

- **FW-SQL-001 is an error:** PostgreSQL refuses the query, so that code already fails when it runs. Fix it before upgrading
  if `fellow check` guards your deploy.
- **The other new rules are warnings** (FW-SQL-002, FW-SQL-003, FW-ROUTE-013, FW-ENTITY-002, FW-JOB-002, FW-JOB-003). They fail
  only `fellow check --strict`. All of them are *Preview*: `fellow docs diagnostics` says how each one decides.
- **In CI, run `fellow migrate` before `fellow check`,** with PostgreSQL as a service, to include the rules that need a
  database. Without one, the check passes as before and says what it did not verify.
- **`fellow migrate` may end with warnings,** about jobs and workflows that wait in that database and that this release
  does not understand. The exit code does not change.

## 1.0.0-beta.1

The first beta. An application on `1.0.0-alpha.60` needs no change in its code; coming from an older version, read the
notes in between too. What the beta promises, and what has not been validated yet, is in `fellow docs versioning`.

- **Nitro 3 stable (`3.0.26122300`).** `fellow upgrade` raises `nitro` in `package.json`; run `bun install` after it. Until
  then the application keeps building with the release candidate, and `fellow doctor` warns (`nitro version`).
- **`fellow dev` answers only this computer.** Look at this if you open the development server from a phone, from another
  computer, through a name of your hosts file or behind a proxy or tunnel: it now answers `403`. A browser
  gets a page that asks for the code shown in the terminal of `fellow dev`, and is then approved for 24 hours. Or list the
  names and addresses that need no code: `fellow dev --allow app.test,192.168.1.0/24`. For a proxy or tunnel on this
  computer that means its public name and `127.0.0.1`, which lets in everyone who reaches it. `localhost`, `127.0.0.1`
  and any `*.localhost` name work as before.
- **Builds use only what the project installed.** Nitro now downloads optional packages it misses during a local build.
  Fellow turns that off, so a build still fails when a dependency is missing from `package.json`.
- **Ranges.** New modules and applications declare `^1.0.0-beta.0`. The `^1.0.0-alpha.0` of older ones accepts the beta:
  change it only when the module starts to depend on something new.
- **npm tags.** The channel is now `@beta`. `latest` and `alpha` point at the same version until 1.0.0.
- **Queue.** `fellow work` keeps to `--concurrency`, and `fellow work --once` runs every ready job. In a database with few
  jobs, one claim could take them all and leave some waiting for minutes. Nothing to change.

## 1.0.0-alpha.60

- `fellow build` (the default `aot` profile) no longer fails with `TS18068` when `tsconfig.json` declares
  `contentMappers`. A project that moved to `--profile production` only because of that error can go back to
  `fellow build`; mind that the server is then the executable in `.output/aot/`, so the start command and the container
  image change with it (`fellow docs deployment`). Nothing else to do.

## 1.0.0-alpha.59

- **Security fix in `createOidcClient`:** a login now finishes only in the browser that started it. `authorizationUrl()`
  sets a 10-minute cookie on the response and `callback()` / `exchange()` refuse any other browser with
  `400 auth.oidc_state_invalid`. Routes generated by `fellow make:auth --oidc` are protected by the upgrade alone; an
  equivalent check written in the application keeps working and can be removed. Check these cases:
  - Start the login on the same host as `redirectUri`. Starting at `127.0.0.1` with a `localhost` callback, or at `www.`
    with a bare-domain callback, used to work and is now refused. The same goes for an application with one domain per
    tenant and a single callback: send the person to the callback's host first (`fellow docs auth` has the code).
  - Call `authorizationUrl()` and `callback()` directly in route handlers. Inside `runAsTenant`, a job or a script there
    is no response to carry the cookie: it logs `auth.oidc_unbound_login` and the callback route refuses that login.
  - Tests that call `authorizationUrl()` themselves and then the callback route should go through the login route with
    `app.agent()`, which keeps cookies.
  - Logins in progress during the deploy are refused once; the person signs in again.
- **`createOidcClient` recovers after a provider outage.** A failed discovery was remembered until the process
  restarted. It is now retried on the next login, and an unreachable provider is reported as `503 auth.idp_unavailable`
  instead of a generic `500` (or `401 auth.oidc_failed` on the callback).
- **Security fix in request bodies:** a `multipart/form-data` body with many fields of the same name could hold the
  process for over a minute. Upgrading is enough. A form may now carry at most 1000 fields and files; a route that
  takes more sets `maxFormParts` next to `maxBodyBytes`, and the rest answer `413 request.too_many_parts`.
- **`notify` returns `ok: false` in two cases that used to be `ok: true`.** Look at code that reads the result:
  - The recipient has no e-mail or phone for the channel: `{ ok: false, skipped: 'no_address' }`. A job that throws when
    `!result.ok` would now retry until it is dead; make it `!result.ok && !result.skipped`.
  - Production, and the channel was never configured: it fails with `notification.channel_not_configured` in the log
    instead of writing the message there. Before deploying, check that `SMTP_URL` (and the variable of each other
    channel in `app.ts`) is set. To keep a channel in the log on purpose, configure it with `logChannel()`.
    `fellow work` needs `NODE_ENV=production` for this: without it, the worker still writes the message to its log.
- **Test apps have job queues of their own.** `runJobs()` in a test no longer runs jobs that another process queued. A
  test that dispatches for a separate `fellow work`, or reads `fellow_jobs.queue` with SQL, passes
  `createTestApp({ sharedQueues: true })`.
- **AI agents:** quotas now charge the answer, the tool rounds and the system message, so the same limit lasts less:
  review `quota.limit`. Remove code of your own that called `consumeQuota` with the rest after `agent.run()`, or it is
  counted twice. The audit log keeps `promptChars` instead of `promptPreview`; set `auditPrompt: true` to keep both.
- **A route handler that returns a `Response` answers 500** instead of `200 {}`, unless the route declares a
  `contentType` that is not JSON, and then the `Response` is sent (`fellow docs routes`, "Streams and images").
- **`app.checkIsolation()` throws when it finds a leak.** A test that expected leaks passes `reportOnly: true`.
- **Container images:** if your `Dockerfile` came from the deployment guide, add `tsconfig.json` and `src` to the runtime
  stage (`fellow docs deployment`).
- Files in `public/` go out with `Cache-Control: no-cache`. A CDN rule of your own for those paths still applies.

## 1.0.0-alpha.58

- Documentation and manifest only, no code changes needed: `FELLOW_MANIFEST.notYet` no longer lists embeddings-based
  search, available since 1.0.0-alpha.54 as `fellow context --semantic` (opt-in) and pgvector `vectorSearch()`.

## 1.0.0-alpha.57

- **Bun AoT is now the default build profile** ([ADR 0046](adr/0046-bun-aot-default-delivery.md)): `fellow build`
  now emits a native executable in `.output/aot/<name>` with `.output/aot/public/` next to it (`.env` autoload stays
  enabled; `--trim` stays opt-in and disables `bunfig.toml`).
  - If your scripts, CI, or `Dockerfile` run `bun .output/server/index.mjs`, switch to
    `fellow build --profile production` (or update them to ship `.output/aot/` and run `./.output/aot/<name>`).
  - If you cross-compile with `--target`, pass `--profile compiled --target <target>` (`--target` is refused under
    `aot`).
  - If you rely on `startTelemetry()` (OpenTelemetry SDK loaded by computed `import()`), build with
    `--profile production`.
- **Stack Advisor**: `aot-binary` is now the default deploy target for server applications (`bun-server` and
  `compiled-binary` remain valid). `fellow new --stack` syncs `scripts.build` and `scripts.start` accordingly.

## 1.0.0-alpha.56

- Documentation and `@fellowframework/astro` polish: `ai` now appears under **Build** instead of **More**, card
  descriptions preserve identifier underscores (`FELLOW_CACHE`, `fellow_jobs`), `getting-started.md` opens with a
  plain-language intro and 2-minute quickstart, `ai.md` / `ADR 0045` reference `fellow_audit_log`, and `vue.md`,
  `react.md`, and `agents.md` link to the latest streaming AI and safe SQL tools.

## 1.0.0-alpha.55

- **Live interactive Operations Dashboard:** `/__fellow/ops` now includes rolling-window latency/throughput cards with
  inline SVG sparklines (backed by a bounded in-process ring buffer and Bun 1.5 `node:diagnostics_channel`), a Live SSE
  toggle (`GET /__fellow/ops/stream`), and CSRF-protected action buttons (`POST /__fellow/ops/action` for `job.retry`,
  `job.cancel`, `workflow.cancel`, and `query.cancel`). The HTML response uses a per-response CSP script nonce.
  No app code changes are required if `opsDashboard: true` is already enabled.
- **Snapshot shape:** `OpsDashboardSnapshot` adds a `metrics` field (`requests`, `queries`, `jobs`, `outbound`,
  `diagnosticsChannelActive`).

## 1.0.0-alpha.54

- **Contract-graph expansion in `fellow context --pack`:** top-ranked items now expand 1-hop contract links
  (`entity ↔ migration ↔ policy ↔ test`, `page ↔ component`, `route ↔ module.ts`) alongside AST imports at zero
  install cost.
- **Optional `bun:sqlite` hybrid search (`fellow context --semantic`):** strictly opt-in when
  `FELLOW_EMBEDDINGS_URL` is configured, caching Float32 vectors in `.fellow/embeddings.sqlite` and merging BM25 +
  cosine similarity via Reciprocal Rank Fusion (always falling back cleanly to lexical search).
- **Safe `pgvector` helper (`@fellowframework/core/ai`):** `vectorSearch()` and `buildVectorSearchSql()` enable
  `hnsw.iterative_scan = 'relaxed_order'` for `FORCE RLS` compatibility and apply an outer `ORDER BY distance ASC`
  to avoid unsorted cosine HNSW scans ([pgvector/pgvector#1089](https://github.com/pgvector/pgvector/issues/1089)).

## 1.0.0-alpha.53

- **Streaming AI (`@fellowframework/core/ai` + Vue/React):** `agent.stream()` and `toSseResponse()` stream SSE deltas
  with pre-token failover, `usage.cost`/`raw`, Bun 10 s idle-timeout protection, `: ping` heartbeats, and immediate
  abort cleanup on disconnect. New `useAiStream` hook in `@fellowframework/vue/ai` and `@fellowframework/react/ai`.
- **Safe local SQL debug (`fellow db:query` / MCP `fellow_db_query`):** strictly read-only (`BEGIN READ ONLY` +
  `ROLLBACK`, `query.cancel()` timeout, forced `LIMIT` 1–200, default 50), disabled in production, masks sensitive
  columns and `redactKeys`, and normalizes Bun's `Int32Array`/`Float32Array` results with `Array.from()`
  ([oven-sh/bun#51179](https://github.com/oven-sh/bun/issues/51179)).
- **ADR 0043 / CLI docs updated:** accurately notes that Bun 1.5's typed-array return on binary/prepared `integer[]`
  and `real[]` queries is intentional wire-format behavior.

## 1.0.0-alpha.52

- **Hardened `@fellowframework/core/ai`:**
  - **Bug fix:** tool definitions now forward `inputSchema: toJsonSchema(tool.input)` to OpenAI-compatible providers.
  - **Approval replay protection:** approved destructive tools claim an atomic tenant-scoped lock (`cache.add`,
    default 300 s, `approvalLockTtlSeconds` / `claimApproval`), rejecting concurrent double-execution with `409
    ai.approval_already_used`.
  - **404 failover:** provider chains now fail over on HTTP `404` unavailable models by default
    (`failoverOnNotFound: false` opts out).
  - **Cost, raw & partial usage:** `usage.cost` and `usage.raw` are preserved, and failed runs throw `AiRunError`
    carrying partial `usage` and `steps`.
  - **Structured output:** `agent.run(prompt, { output })` parses JSON (including fenced blocks) and validates it
    into typed `result.data`.

## 1.0.0-alpha.51

- **Five AI-agent-first bets ([ADR 0045](adr/0045-five-bets-to-surpass-laravel-ai-first.md)):**
  - **`fellow simulate` / MCP `fellow_simulate`:** validate proposed file overlays in an isolated temporary directory
    (Architecture Validator, approvals, optional type check, affected tests) without touching disk.
  - **`fellow db:explain` / MCP `fellow_db_explain`:** strictly read-only `EXPLAIN (FORMAT JSON)` inside a rolled-back
    `READ ONLY` transaction with `query.cancel()` timeout, warning on sequential scans and non-`LEAKPROOF` functions
    under `FORCE ROW LEVEL SECURITY`.
  - **`@fellowframework/core/ai`:** dependency-free multi-tenant AI SDK (`defineAgent`, `defineAiTool`,
    `createAiProvider`, `openaiCompatibleProvider`) with failover, per-tenant token quotas, PII/secret redaction,
    hash-chained audit trails, permissions, and human-approval gates on destructive tools. See [AI agents](ai.md).
  - **Operations control plane:** `/__fellow/ops` now shows active PostgreSQL queries and tenant AI runs/tokens, plus
    new `fellow ops:queries` and `fellow ops:cancel <pid>` commands.

## 1.0.0-alpha.50

- **Frozen approval snapshots on `task:evidence`:** tasks already in `awaiting-approval` keep the approvals recorded
  in their own `evidence.json`, so edits from later tasks/branches no longer contaminate an older task's pending list.
- **Key-level `auth.change` diffing for `app.ts`:** `baseline.json` now records per-key hashes of
  `defineApp({ ... })`. Changes limited to rendering keys (`ssr`, `errorPage`, `notFoundPage`) no longer ask for
  `auth.change`; any other key change (or unparseable `app.ts` / older baseline) fails closed and names the changed
  keys.
- **New `runAsServedTenant(tenantId, fn, { module?, identity? })`:** fail-closed helper for public routes and jobs
  that verifies the tenant exists and is not suspended (and that `module` is active and entitled) before binding the
  tenant context.
- **Filtered OpenAPI contracts:** `openapi.include` / `openapi.exclude` globs (and exported `filterOpenApiDocument`)
  keep only matching paths and transitively referenced `components.schemas`.
- **Stable error codes in `useForm`:** `@fellowframework/vue` and `@fellowframework/react` expose `errorCode` from the
  last `ApiError` (`auth.forbidden`, `rate_limit.exceeded`, etc.) so applications can localize errors by code.

## 1.0.0-alpha.49

- **Database query timeouts with `query.cancel()`:** set `FELLOW_DB_QUERY_TIMEOUT_MS` (default `0`, disabled) to cancel
  slow or stuck SQL queries via Bun 1.5's `query.cancel()` without dropping the connection, returning HTTP 503
  `db.timeout`. Readiness checks (`dbHealth()`) now time out after 3 000 ms.
- **Atomic Redis rate limits:** `FELLOW_CACHE=redis` now uses Bun 1.5's `increx` (`INCREX ... BYINT 1 EX <ttl> ENX`)
  on Redis 8.8+ / Valkey 9.2+, falling back once to an atomic Lua `EVAL` on older servers instead of two-step
  `INCR` + `EXPIRE`.
- **Parallel test runs:** `fellow check --tests --parallel` passes `--parallel` to `bun test`.
- **Security fix in `fellow make:auth --oidc`:** the generated `mapOidcClaims()` now returns `tenantId: null` instead
  of copying `claims.tenant_id` straight from token claims. Resolve tenants from a database mapping table.
- **Vue 3.6 Vapor HMR fix:** `compileSfc` in `@fellowframework/build` now handles `vapor` components in HMR mode and
  emits `__sfc__.__vapor = true`.

## 1.0.0-alpha.48

- **`fellow check` runs `bun check` again**, also with TypeScript 7.1 installed and with content mappers. It reports
  what `tsc` 7.1 reports and is faster. Nothing to change; `FELLOW_TYPECHECKER=tsc` keeps the application's `tsc`.
  Keep `typescript` installed: `fellow inspect` and `fellow_types` use it.
- **New, optional: `fellow build --profile aot`** builds an executable compiled ahead of time into `.output/aot/`
  (about 40% less memory, experimental, only for the platform that builds it), and `--trim` makes the executable of
  either profile smaller. The default build is unchanged. See [deployment](deployment.md).

## 1.0.0-alpha.47

- **Bun 1.5 is required.** Run `bun upgrade` first, then `fellow upgrade` (it raises `engines.bun` in `package.json`)
  and `bun install`. On an older Bun, every command but `doctor`, `help` and `version` stops with `FW-ENV-009`, and the
  server prints the reason and exits.
- Docker images: build and run on `oven/bun:1.5-slim`.
- Bun 1.5 itself changes a few defaults that Fellow already handled (production builds, `Bun.serve` in production
  mode). In your own tests, `.resolves`, `.rejects` and `toThrow()` on an async function now need `await`.
- Nothing else changes: the default build is still `.output/`. Ahead-of-time compilation was measured and stays out
  of the defaults ([ADR 0043](adr/0043-bun-1-5-minimum.md)).

## 1.0.0-alpha.46

Fixes found by an application in production use. Nothing to change in most applications.

- **`fellow check` may report two things it missed before.** `FW-ARCH-004` now follows value imports: a page that
  imports a constant from a file that imports `@fellowframework/core` is refused (it already failed in
  `fellow build`). Use `import type`, or move the value to a file with no server imports. `FW-PAGE-003` warns when a
  page sets `ssr: true` and `app.ts` does not set `ssr`: state it (`ssr: false` renders only those pages on the server).
- **Fewer migration warnings.** `FW-MIG-006` no longer reads function and procedure bodies, and a trigger
  `before truncate` is not destructive. A destructive statement inside a function body still needs approval.
- **Applications with `idempotent` routes:** run `fellow types` once (the route table of `src/fellow.gen.ts` gains
  `idempotent: true`; `dev` and `build` do it). The typed client then sends `Idempotency-Key` for those routes.
- **Pages:** a 4xx from a page during an Inertia visit now renders the error page instead of a JSON error in a modal.
- **New option:** `redactKeys` in `app.ts`, for sensitive field names that are not English.
- A route whose id does not start with its module's id answers 404 under `moduleActivation`; the server log now says
  why (`route.module_unknown`). `fellow check` already refused it (`FW-ROUTE-001`).

## 1.0.0-alpha.45

- **TypeScript 7.1 is the type checker.** `fellow check` now runs the `tsc` of the TypeScript installed in the
  application when it is 7.1 or newer, and `bun check` only with an older TypeScript or none. `fellow upgrade` raises
  `typescript` to `^7.1.2` in `package.json`; then run `bun install`. `FELLOW_TYPECHECKER=bun` keeps `bun check`.
- **Expect a few new errors the first time:** TypeScript 7.1 is stricter than 5.9 and than Bun 1.4's `bun check` about
  conditional types that distribute over a union (`TS2344`). They are real: fix the type, do not silence it.
- **New for agents:** `fellow inspect <file>` and the MCP tool `fellow_types` (see `fellow docs agents`). Both need
  TypeScript 7.1; `fellow doctor` says which one is installed.
- **Astro sites:** to have `.astro` files checked, add `@astrojs/ts-content-mapper` to `devDependencies` and
  `"contentMappers": [{ "package": "@astrojs/ts-content-mapper", "extensions": [".astro"] }]` to `tsconfig.json`. New
  sites come with it. `fellow check` no longer asks an Astro site for `src/fellow.gen.ts`.
- Content mappers run with Bun, not with the machine's Node.js. One that only works on Node (today,
  `@vue/content-mapper`) fails under `fellow check`: remove it from `tsconfig.json` until it supports Bun.

## 1.0.0-alpha.44

- **Run `fellow migrate`:** the core migration `0010_cache` adds `fellow_cache`, used only with `FELLOW_CACHE=postgres`.
- **Redis, Valkey or KiviDB are no longer needed for several processes.** Real-time channels cross processes through PostgreSQL by default,
  and `FELLOW_CACHE=postgres` shares the cache and the rate limits. Applications that set `FELLOW_CACHE=redis` or
  `FELLOW_BROADCAST=redis` keep working as they are; to drop that server, set `FELLOW_CACHE=postgres`, remove
  `FELLOW_BROADCAST` and `REDIS_URL`, and restart every process together (during a mixed rollout, the two sides do not
  hear each other).
- **Behind PgBouncer in transaction mode,** set `DATABASE_DIRECT_URL`. Without it, channels work only inside each
  process, as before, and jobs start at the next poll.
- **`defineChannel` refuses what it used to ignore:** an `access` other than `'tenant'` or `'public'`, and unknown
  options. If the application now fails to start with `broadcast.invalid_access`, the channel was open to every member of
  the tenant: write `permission: 'module.entity.read'` beside `name`, not inside `access`.
- **`FELLOW_CACHE` and `FELLOW_BROADCAST` refuse unknown values** instead of falling back to memory.
- Remove polling that only existed because a job's broadcast did not reach the browser.

## 1.0.0-alpha.43

- **`idempotencyKey` of `dispatch` and `startWorkflow` is per tenant.** Two tenants using the same key used to collide:
  the second job was dropped, and the second `startWorkflow` returned the first tenant's instance id. If you put the
  tenant id in the key to avoid that, you can keep it. Keys already stored still match within their own tenant. The
  stored value (`fellow_jobs.idempotency_key`, `fellow_workflows.idempotency_key`) now starts with the tenant id, which
  matters only to SQL that reads it. While instances of both versions run, the old ones do not recognise keys stored by
  the new ones: finish the rollout quickly if a repeated job would hurt.
- **Clean shutdown:** remove your own calls to `closeDb()` on `SIGTERM` in the web process, if any: Fellow does it.

## 1.0.0-alpha.42

- **Documentation only.** `fellow docs agents` explains that the MCP figure of `fellow agent:budget` is the cost in
  clients that load every tool upfront (Claude Code defers them). Nothing to change.

## 1.0.0-alpha.41

- **`PreToolUse` hook fix.** 1.0.0-alpha.40 could deny harmless commands (heredoc commit messages mentioning `npm`
  or `node`, reading `.fellow/approvals.json` into another file) and let `DROP`/`TRUNCATE` through after a leading
  `grep` or `git` command. Update `@fellowframework/cli` (`bun install`); nothing else to change.

## 1.0.0-alpha.40

- **Stricter `PreToolUse` hook.** The hook now also refuses or escalates the shell forms of the actions it already
  gated (writes to `.fellow/approvals.json`, `.env` and applied migrations through redirection or `sed -i`; `npm` and
  `fellow approve` behind `sh -c` or env prefixes; `TRUNCATE` without `TABLE`; `rm -fr`). Nothing to change: the
  hook ships with `@fellowframework/cli`, so `bun install` updates it.

## 1.0.0-alpha.39

- **`FW-RUNTIME-001` (warning).** `fellow check` reports lockfiles of Node package managers (`package-lock.json`,
  `npm-shrinkwrap.json`, `yarn.lock`, `pnpm-lock.yaml`). Delete them and keep `bun.lock`; `fellow check` fails on it
  only with `--strict`.
- **`fellow agent:budget`.** New read-only command: tokens loaded before the first task, per assistant, and the cost
  of the `fellow mcp` tools (`fellow docs agents`, "Context budget"). Nothing to change in existing applications.

## 1.0.0-alpha.38

- **Nitro bumped to `3.0.261211-rc`.** `@fellowframework/build`, the CLI project templates (`web`, `saas`, `api`,
  `module`) and the framework manifest now pin `nitro@3.0.261211-rc` (replacing `3.0.261103-rc`). In existing
  applications, update `nitro` in `package.json` to `3.0.261211-rc` and run `bun install`.

## 1.0.0-alpha.37

- **Pending approvals discovery and faster `fellow approve` workflows.**
  - `fellow approve` (with no arguments, in a terminal) now finds every pending approval across active tasks and walks
    through them one by one with `[y/N]` confirmation.
  - `fellow approve <task>` (for example `fellow approve 53` or `fellow approve 0053`) resolves a unique task prefix,
    infers the task's pending approval(s) such as `auth.change` or `migration.destructive`, and prompts `[y/N]` without
    retyping the action name.
  - `fellow approvals --pending`, `fellow approvals --all` and the read-only alias `fellow approve list [--pending]`
    list pending and/or recorded approvals (including `--json`, and allowed by the `PreToolUse` agent hook while
    mutating `fellow approve` remains human-only).
- **Complete CLI reference in `fellow docs cli` (`/docs/cli`).** Every one of the 105 CLI commands (plus `help` and
  `version`) is now documented with its exact usage signature and every option, kept in sync by `bun run docs:cli` and
  verified in the test suite.
- **Clickable documentation links in `<fellow-ask>` (`@fellowframework/ask`).** `parseSections` now extracts leading
  `Source: <url>` lines into `Section.url` (inheriting GitHub/Astro-compatible `#heading-slug` anchors for
  `## Title — Heading` subsections, including ADRs) and rejects unsafe URL schemes. `<fellow-ask>` renders clickable
  `::part(source-link)` anchors in both fallback passages and model-answer citations and dispatches a cancelable
  `fellow-ask-navigate` event; `searchTool` also emits `Source: <url>` for MCP/WebMCP agents.

## 1.0.0-alpha.36

- **Agent-first contract completions ([ADR 0037](adr/0037-agent-first-contract-completions-and-product-boundary.md)).**
  - **Routes & pages:** `defineRoute({ contentType })` writes raw XML/text/binary responses (for `/sitemap.xml`,
    `/robots.txt`, etc.) and emits the exact media type in OpenAPI 3.2.1; non-API `GET`/`HEAD` routes returning `404`
    render the HTML error page when browsers send `Accept: text/html`; `definePage` now supports `redirect()` before
    props validation, per-page `ssr?: boolean`, and deduplicates `<meta name>`, `<meta property>` and
    `<link rel="canonical">` in `document.head` against `index.html`; `defineApp({ trailingSlash })` adds `'strip'`
    and `'add'` 301 canonicalization.
  - **Middleware & global module disable:** `MiddlewareContext` always exposes `params`, and
    `defineMiddleware(..., { phase: 'after-input' })` runs after access, tenant, CSRF and input validation with
    validated `params` and `input`. With `moduleActivation: true`, `fellow module:disable <id>` (and `updating` /
    `uninstalled`) now also applies to `tenant: 'none'` public routes and pages (`assertModuleEnabled`).
  - **Database & migrations:** `sql`, `query` and outer `transaction` automatically retry PostgreSQL `0A000`
    (`cached plan must not change result type`) after live `ADD COLUMN` migrations; `fellow check` warns with
    `FW-MIG-006` when a migration runs `UPDATE`/`DELETE` on an RLS-enforced table without `app.tenant_id`.
  - **Testing & retention:** `TestApp.request()` now follows Nitro's `rou3` route precedence; `app.createTenant()`
    tracks created tenants and cleans them up on `app.close()`; `applyRetention` / `runRetention` / `fellow retention:run --tenant`
    accept `tenantIds`; `fellow test` honours `.env.test` over values Bun loaded from `.env` while preserving explicit
    shell overrides.
  - **CLI ergonomics:** new `fellow make:migration <module> <name> [--global]`; `fellow make:page` accepts `--path` and
    `--component`; `fellow make:schedule` reports full import/symbol errors on broken jobs; `fellow upgrade` updates
    `.fellow/stack.json`; `fellow task:new` accepts test directories (`modules/<m>/tests`) and `--file` scope prefixes
    (including directory prefixes like `.agents/skills/`); `fellow task:check` no longer over-predicts `auth.change` on
    ordinary route body/handler edits.

## 1.0.0-alpha.35

- **Simpler `[y/N]` interactive confirmation in `fellow approve` and `fellow registry:trust`.** Both commands now
  print the resolved target and ask for a single `[y/N]` confirmation (default No: Enter, `n` or Ctrl+D cancels;
  `y` or `yes` confirms) instead of asking you to retype the full target string or `"trust"`.
- **Short task prefixes in `fellow approve`.** Passing a unique task prefix (such as `0037` or `37`) to task-level
  approvals like `fellow approve auth.change 0037` now displays and records the canonical full task id in
  `.fellow/approvals.json`, so it always matches `fellow task:evidence`. Unknown or ambiguous task prefixes now fail
  with exit 2 (`FW-CLI-001`) instead of an internal error (`FW-CLI-070`).

## 1.0.0-alpha.34

- **Pre-auth IP rate limiting and `userinfoBearer` abuse protection ([ADR 0036](adr/0036-pre-auth-rate-limits-service-api-keys-and-production-openapi.md)).**
  `defineMiddleware` accepts `{ phase?: 'before-auth' | 'after-auth' }` and `rateLimit({ by: 'ip' })` runs in
  `before-auth` automatically so floods stop before `resolveAuth` touches PostgreSQL or an external IdP.
  `userinfoBearer` adds `negativeCacheTtlSeconds` (default `15` s for `401`/`403`; never caches `5xx`), per-IP
  `failureLimit` (default `{ limit: 30, window: 60 }` on distinct invalid tokens, returning `429 rate_limit.exceeded`
  without calling the IdP across routes and `/__fellow/*` endpoints), and an optional `match` predicate.
- **Built-in tenant-scoped service API keys (`apiKeyBearer`).** Run `fellow migrate` to apply core migration
  `0009_api_keys` (`fellow_api_keys`). `@fellowframework/core` now exports `createApiKey`, `listApiKeys`,
  `revokeApiKey`, `rotateApiKey`, `pruneApiKeys` and `apiKeyBearer()` (prefix `'flw_'`, SHA-256 only, audited,
  excluded from `tenant:export`, pruned by daily retention, and tracked by `fellow approve auth.change`).
- **Production OpenAPI 3.2.1 endpoint (`GET /__fellow/openapi.json`).** Opt in via `defineApp({ openapi: true | { access?, title?, version?, servers? } })`
  (disabled by default → `404`; defaults to `access: 'authenticated'`; bundled at build time so it works in `.output/`
  and compiled binaries).
- **Iframe embedding (`security.frameAncestors`) and cross-site sessions (`session`).** `defineApp({ security: { frameAncestors, headers }, session: { sameSite, partitioned, ttlSeconds } })`
  lets apps allow trusted iframe ancestors via CSP `frame-ancestors` (omitting `x-frame-options`) and issue
  `SameSite=None; Secure; Partitioned` (CHIPS) session cookies consistently on `startSession` and `endSession`.
- **`make:isolation` works without local factories.** Route-only modules now generate a clean custom-seed
  `isolation.test.ts` using `app.checkIsolation({ module, seed(tenantId) })`.

## 1.0.0-alpha.33

- **`fellow new` separates `--template` from `--frontend` ([ADR 0035](adr/0035-separate-templates-from-frontend.md)).**
  `--template` now has five canonical application shapes (`web`, `saas`, `astro`, `api`, `module`) and
  `--frontend vue|react` selects the Inertia adapter for `web`, `saas` and `module` (default `vue`), enabling
  `fellow new app --template saas --frontend react` and `fellow new mod --template module --frontend react`.
  Existing commands using `--template react` (and `--template vue`) keep working as shorthands for
  `--template web --frontend react|vue`. In Stack Advisor JSON (`fellow stack --json`, `fellow_plan_stack`), React
  web apps now report `blueprint.template: "web"` with `blueprint.answers.frontend: "react"` (and React SaaS reports
  `"saas"` + `"react"`).

- **`fellow openapi` now emits OpenAPI 3.2.1 ([spec](https://spec.openapis.org/oas/v3.2.1.html)).** `buildOpenApi`
  sets `openapi: "3.2.1"`, emits native OpenAPI 3.2 top-level module `tags` (`name`, `summary`, `description`,
  `kind: "nav"`), omits empty `parameters`, and emits a bodyless `204` response (`No Content`). OpenAPI 3.2 is
  backwards-compatible with 3.1 JSON Schema Draft 2020-12 tooling.

- **`fellow dev` and `fellow registry:serve` exit 3 (`FW-ENV-007`) when a port cannot be bound.** Starting a server
  on an occupied port (`EADDRINUSE`), a privileged port (`EACCES` on `listen`), or an unavailable interface
  (`EADDRNOTAVAIL`) now reports an environment error (`FW-ENV-007`, exit 3) with a `--port` / `--host` suggestion
  instead of falling through to `FW-CLI-070` ("bug in Fellow"), invalid `--port` values fail with exit 2 (`FW-CLI-001`),
  and `fellow dev --json` writes `[fellow]` startup logs to stderr so stdout stays valid JSON.

## 1.0.0-alpha.32

- **External Bearer authenticators (`bearer` in `app.ts`, [ADR 0034](adr/0034-external-bearer-authenticators.md)).**
  `defineApp({ bearer })` now accepts a `BearerAuthenticator` (or an array of them) alongside Fellow's built-in HS256
  tokens, covering routes, pages, SSE channels (`/__fellow/events`), `/__fellow/knowledge.txt` and `/__fellow/ops`.
  `@fellowframework/core` ships `jwksBearer` (asymmetric OIDC/OAuth2 JWTs via JWKS) and `userinfoBearer` (OIDC access
  tokens via `userinfo_endpoint` with same-origin enforcement and SHA-256 caching). If you worked around external
  Bearer tokens with `signature: 'external'` or a token-exchange route, move verification into `bearer` in `app.ts`
  and declare real `access` and `tenant: 'required'` on your routes (`fellow docs auth`).
- **`app.call()` honours `Authorization` and `Cookie` headers when `identity` is omitted.** Existing tests that omit
  both `identity` and auth headers stay anonymous; tests that pass `identity: null` explicitly still bypass header
  parsing.
- **Credential-issuing code now requires `fellow approve auth.change`.** `task:evidence` and `fellow approve` inspect
  created and modified non-test source files for `signToken`, `startSession`, `createOidcClient`, `createEdgeAuth`,
  `jwksBearer`, `userinfoBearer`, `buildIdentity`, `definePolicy` and `signature: 'external'` (plus routes calling a
  service that invokes `signToken` or `startSession`), as well as `policies/**` files and `policy` contract changes.
  Nothing changes for running applications; new tasks that mint credentials or add `signature: 'external'` routes now
  pause in `awaiting-approval` until approved (`fellow docs agents`).

## 1.0.0-alpha.31

- **`smtpChannel` addresses the recipient by name.** When the recipient given to `notify` has a `name`, the `To`
  header is `Name <address>` instead of the bare address. Nothing to change; if a test reads the raw `To` header
  from a fake SMTP server, expect the name there.

## 1.0.0-alpha.30

Nothing to change in application code; these notes say what behaves differently.

- **New optional mail fields:** `replyTo`, `from`, `headers`, `attachments` (`fellow docs services`). They are
  checked before any channel sees them: a line break in an address or header value fails that channel
  (`notification.invalid_mail`, in `notify`'s result and the log). Existing messages are not affected: the subject,
  text and HTML are not checked.
- **`task:check` judges a plan against the start of the task.** A plan that `add`s something already there before
  `task:new` still warns (FW-TASK-005, now worded "already existed when the task started"); what the task itself
  created no longer does, and a `remove` already carried out is no longer an error. A new warning, FW-TASK-007, flags
  a `verifiedBy` entry that is a file `fellow test` does not run.
- **Baselines are smaller.** `task:new` stores a digest per contract instead of its JSON (about 20 KB instead of 100
  KB). Old baselines keep working. An older CLI reading a new baseline would report every contract as changed: use
  the same CLI version across the team before building evidence.
- **`testIdentity({ name })` keeps the name.** A test that relied on `identity.name` being absent sees it now.
- Generators: `make:route --permission <existing>`, field types `strings`, `uuids` and `json`, a clear error for
  `make:page records.ata` (use `records/Ata`), and `task:new --module <id> --test "<test>"` for small changes
  ([ADR 0033](adr/0033-small-changes-get-a-complete-plan-from-task-new.md)). Run `fellow upgrade` to refresh the
  `fellow-feature` skill, which teaches them.
- `storage.temporaryUrl(path, seconds, { cache: false })` answers `Cache-Control: no-store`; URLs issued by earlier
  versions keep working (ADR 0031, amended).

## 1.0.0-alpha.29

- **A schedule whose payload the job rejects now stops the application from starting.** Before, such a schedule
  loaded, and at every run the scheduler logged `schedule.failed` and queued nothing; `fellow check` passed. Now
  `defineSchedule` throws `schedule.invalid_payload`, `fellow check` reports FW-LOAD-001 on the schedule file, and
  `fellow dev`, `fellow build` and `fellow work` stop with that error. The usual case is `make:job` followed by
  `make:schedule`: the generated job requires `{ id }` and the schedule sends `{}`. Run `fellow check` before
  deploying; for each schedule it reports, either set `payload` in the schedule or let the job accept it (for
  example `payload: z.object({})` for a job that finds its own rows). Those schedules never queued anything, so
  fixing them changes nothing that used to work.
- `fellow make:schedule` now loads the job first. It stops with a usage error when `modules/<module>/jobs/<job>.ts`
  does not exist (it used to write an import that did not resolve) or when the job's payload rejects `{}`.

## 1.0.0-alpha.28

- **Read this first: `fellow work` now deletes expired data once a day (ADR 0032).** If a module declares
  `retention` and you never scheduled `fellow retention:run`, an upgraded worker deletes every row older than those
  policies within a minute of starting, if it starts after 03:00 UTC (otherwise at 03:00 UTC that day). The same run deletes finished jobs, workflows and delivered events older than
  `FELLOW_OPERATIONS_RETENTION_DAYS` (default 30), expired sessions and idempotency keys, and audit entries older
  than `FELLOW_AUDIT_RETENTION_DAYS` when set. Before upgrading the worker:

  ```bash
  fellow retention:run --dry-run   # rows each module policy would delete, per tenant
  ```

  To keep running it yourself, add `retention: false` to `defineApp` in `app.ts`; to move it, `retention: { hour: 5 }`
  (UTC). If you already run `fellow retention:run` from a cron job, you can remove it (running both is harmless).
  The two variables keep their meaning, `0` included (`FELLOW_AUDIT_RETENTION_DAYS=0` is off); a value that is not
  a whole number of days now fails with `config.invalid` instead of being read as `NaN`.
- With `--json`, and in `fellow mcp`, application logs written during a command now go to stderr, so stdout holds
  only the JSON object (or the protocol). A script that read `info` log lines from the stdout of `fellow work --json`
  reads them from stderr.
- **`storage.temporaryUrl` works on the local disk (ADR 0031).** It used to throw `storage.unsupported` outside S3; it
  now returns a signed `/__fellow/files/...` URL that the server delivers. Nothing to change. If you worked around it
  (a file kept as a `data:` URI in a table, a route that returns base64), you can store the file with `storage.put`
  and return `storage.temporaryUrl(path)` instead (`fellow docs services`). A custom `StorageDisk` with its own
  `temporaryUrl` receives a third argument, `{ download? }`, which it may ignore. Lifetimes outside 1 second to
  7 days now throw `storage.invalid_expiry` on every disk (S3 refused longer ones already).
- New generator options, nothing to migrate: `make:route --public [--limit 30]` (public route rate limited per IP),
  `make:schedule --tenants none` (one maintenance job instead of one per tenant), and `--table <name>` on
  `make:entity` / `make:resource` (a table name other than the English plural).

## 1.0.0-alpha.27

- `fellow task:new` numbers a task after the highest number in `.fellow/tasks/`, so a deleted task, or one that exists
  only on another branch, no longer gives two tasks the same number. Tasks that already share a number keep it;
  rename one directory (and the `id` in its `plan.json`) if the order matters to you.

## 1.0.0-alpha.26

- Page tests written by `fellow make:page` pass when `app.ts` sets `loginPath` (as `fellow make:auth` does). A test
  generated by an earlier version expects `401` from an anonymous visit, but with `loginPath` the visit is sent to the
  login page (`409` with `X-Inertia-Location`). Fix it by hand, or delete it and generate the page test again:

  ```ts
  import { getApp } from '@fellowframework/core'
  // ...
  const loginPath = getApp().loginPath
  if (loginPath) {
    expect(response.status).toBe(409)
    expect(response.headers.get('x-inertia-location')).toStartWith(`${loginPath}?redirect=`)
  } else {
    expect(response.status).toBe(401)
  }
  ```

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
