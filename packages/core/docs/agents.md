# Agent-native engineering

Fellow treats an agent as an operator of the engineering cycle: understand, plan, change, verify, report.
Every step is a CLI command with JSON output and stable exit codes, and the same operations are offered over MCP.
No AI provider is required or assumed.

## The cycle

| Step | Command | What it guarantees |
|---|---|---|
| Understand | `fellow context <terms> --pack` | The files a request is about, and the places in them that matter, within a number of tokens ([ADR 0055](adr/0055-context-from-the-content.md)) |
| Simulate | `fellow simulate --patch <json>` | Validate proposed file edits in an isolated sandbox before touching disk (`FW-*` diagnostics, approvals, affected tests) |
| Plan | `fellow task:new "<request>"` then `fellow task:check <id>`; for a small change, `fellow task:new "<request>" --module <id> --test "<test>"` | A baseline is recorded; the plan is complete, traceable and consistent with the project |
| Change | `fellow make:*` (with `--dry-run` first), `fellow fix`, `fellow rename` | Deterministic, idempotent generators; mechanical fixes only |
| Verify | `fellow check --tests --affected`, which an agent with hooks does not end without ([below](#before-an-agent-ends)), `fellow dev:status`, `fellow schema`, `fellow db:explain`, `fellow db:query` | Architecture, types, affected tests, live dev errors, read-only SQL debugging (disabled in production) and PostgreSQL 19 catalog/RLS; failures classified as code, environment or infrastructure |
| Report | `fellow task:evidence <id>` | Evidence Report built from verifiable facts |
| Approve | `fellow approve <action> <target>` (a person) | High-risk actions are bound to a human decision |

The workflows are written down as versioned skills: `fellow skills`, `fellow skills <name>`,
`fellow skills:install --target .claude/skills`, or the full layered setup via `fellow agent:setup` and `fellow agent:check`.

## Layered agent architecture (why one AGENTS.md is not enough)

A single `AGENTS.md` file loads unconditionally on every turn (`always_on`), dilutes context as a project grows, cannot deterministically block dangerous actions, and cannot isolate verification from implementation. Fellow scaffolds and validates a **5-layer agent architecture** ([ADR 0027](adr/0027-layered-agent-architecture.md)):

| Layer | Location | Role | Enforced by |
|---|---|---|---|
| 1. Lean root + scoped rules | `AGENTS.md` / `GEMINI.md` / `CLAUDE.md` / `QWEN.md` + `.agents/rules/*.md` + `.claude/rules/*.md` | Project-wide facts in root (< 35 lines); domain invariants loaded conditionally via Antigravity `trigger: glob`/`model_decision` and Claude Code `paths:` | `fellow agent:check` (`FW-AGENT-001..003`) |
| 2. Progressive skills | `.agents/skills/*/SKILL.md` + `.claude/skills/*/SKILL.md` | Multi-step workflows (`fellow-architect`, `fellow-feature`, `fellow-fix`, `fellow-migration`, `fellow-page`, `fellow-review`, `fellow-docs`, `fellow-security`) with negative triggers | `fellow agent:check` (`FW-AGENT-004`) |
| 3. Deterministic hooks | `.agents/hooks.json` + `.claude/settings.json` + `fellow hook <pre-tool\|stop\|session-start>` | `PreToolUse` gates, defense in depth (blocks `fellow approve`, `.fellow/approvals.json` writes, Node/`npm`, private keys, also behind `sh -c`, env prefixes and redirection; asks before destructive DDL/git, deploys, secrets, `.env` and existing-migration writes) and `Stop`, which checks what the agent leaves ([below](#before-an-agent-ends)) — emitting native Antigravity or Claude Code JSON (`hookSpecificOutput` / `stop_hook_active`) | `fellow hook` + `FW-AGENT-006`, `FW-AGENT-007` |
| 4. Custom subagents | `.agents/agents/*.md` + `.claude/agents/*.md` | Clean-context verification without confirmation bias (`fellow-verifier`, `fellow-security-auditor`, `fellow-docs-steward`) with least-privilege tool allowlists (`disallowedTools` in Claude Code) | `fellow agent:check` (`FW-AGENT-005`) |
| 5. Continuous learning | `/learn` + `fellow agent:check` | Turn session corrections into scoped rules or skills instead of bloating root instruction files | `fellow check` + `fellow docs:check` |

`fellow new` generates this layout automatically whenever assistants are enabled (`--assistants none` omits it). Existing projects can add or refresh it with `fellow agent:setup --dry-run` and `fellow upgrade`.

## Permanent instruction files

`fellow new` and `fellow stack` generate lean, stack-tailored permanent instruction files matching the AI coding assistant(s) in use (auto-detected from the environment or chosen via `--assistants`):

| Tool | File | Role |
|---|---|---|
| Claude Code | `CLAUDE.md` | Permanent project instructions |
| Qwen Code | `QWEN.md` | Permanent project instructions |
| OpenAI Codex (and universal standard) | `AGENTS.md` | Permanent project instructions |
| Gemini CLI / Antigravity | `GEMINI.md` | Permanent project instructions |

Files stay deliberately short (under ~35 lines) following modern context-engineering rules: exact runtime/stack facts, operational commands, progressive disclosure pointers (`fellow intel --json`, `fellow context --pack`, `fellow docs`, `fellow mcp`, `.agents/`), and human approval boundaries — never repeating rules that `fellow check` enforces mechanically. When multiple assistants are selected, one canonical file holds the body and the others include it using each tool's native include syntax (`@AGENTS.md`, or `@[Project Instructions](CLAUDE.md)` in `GEMINI.md` when `AGENTS.md` is not generated).

## Task plan

`.fellow/tasks/<id>/plan.json`, written by the agent after `task:new`:

```json
{
  "id": "0001-archive-documents",
  "request": "Permitir arquivar documentos",
  "requirements": [{ "id": "R1", "text": "POST .../archive sets status to archived" }],
  "ambiguities": [{ "question": "Can archived documents be restored?", "resolution": "No (confirmed by the requester)" }],
  "scope": {
    "items": [{ "kind": "route", "id": "records.document.archive", "change": "add" }],
    "files": []
  },
  "steps": [{ "description": "Generate the route", "command": "fellow make:route records.document.archive --method POST" }],
  "risks": [],
  "acceptance": [{ "id": "A1", "criterion": "Archiving returns the document", "requirements": ["R1"], "verifiedBy": ["archives the document"] }]
}
```

`task:check` rejects plans with empty requirements (FW-TASK-001), unresolved ambiguities (FW-TASK-002), requirements
without acceptance criteria (FW-TASK-003), criteria without tests (FW-TASK-004), references to elements that do not
exist (FW-TASK-005) or to unknown modules (FW-TASK-006). It also predicts the approvals the change will need.

The plan describes changes from the project **as it was when the task started**, and `task:check` judges it against
that state, recorded in the baseline: it can run before the change or after it. An element planned as `add` is
reported only if it already existed at `task:new` (warning FW-TASK-005), never because a generator of the same task
has since created it; an element planned as `modify` or `remove` is an error only if it did not exist at the start,
so a removal already carried out passes. For routes, pages, entities, events, permissions, roles, policies,
notifications and modules the baseline lists the ids; for migrations, services, components and configuration it
looks at their files, and says nothing when a file changed since and it cannot tell.

`verifiedBy` names tests: as the report shows them (`"suite > name"`, or part of it), test files (`*.test.ts`,
`*_test.ts`, `*.spec.ts`), or directories containing test files (`modules/<module>/tests`). A non-test file (such as
`qa/check.mjs`) or a directory containing no test files is refused by `task:new`, warned about by `task:check`
(FW-TASK-007) and can never prove a criterion: the Evidence Report says so in "Not verified".

### Small changes: a complete plan in one command

A fix of a label, a rule inside one module, or a framework upgrade touching root files does not need a plan written by
hand. Name where the change stays (`--module` and/or `--file`) and the tests that will prove it:

```bash
fellow task:new "Archived documents cannot be edited" --module records --test "records.documents.update refuses archived documents"
fellow task:new "Upgrade Fellow" --file package.json --file bun.lock --file .fellow/stack.json --file .agents/skills/ --test modules/home/tests
# make the change and write/run the tests, then:
fellow task:evidence 0007-archived-documents-cannot-be-edited
```

When the change makes a module, `--new-module <id>` says so (*Preview*): the plan has it as a module to add, and its files are in the scope.

The plan is written complete and `task:check` passes at once: the request is requirement R1 and criterion A1, the
tests (`--test`, repeatable) verify A1, and `--module`, `--new-module` and `--file` (all repeatable; `--file` also accepts directory
prefixes such as `.agents/skills/`) define the scope. `--test` requires at least one of the three; an unknown
module, a non-test file, or a directory with no tests is refused before anything is written. Nothing is left out of the
evidence: the same diff, contracts, migrations, architecture, types, tests and approvals as for a full plan, and the
task is `complete` only when those tests pass. Changes outside the named modules/files are reported as out of scope, as
always. Over MCP, `fellow_task_new` takes `tests`, `modules`, `newModules` and `files`. Use a full plan when the request is ambiguous,
touches several modules' contracts, or needs approvals
([ADR 0033](adr/0033-small-changes-get-a-complete-plan-from-task-new.md)).

### The baseline

`task:new` records `.fellow/tasks/<id>/baseline.json`: a hash per project file and a digest per contract. It is
machine data for `task:check` and `task:evidence`, versioned with the task, and about 20 KB for a project of 300 files
(contracts are digests since 1.0.0-alpha.30; baselines written before keep working). There is nothing to read in it:
read `plan.json` and `evidence.md`.

## Evidence Report

`task:evidence` writes `.fellow/tasks/<id>/evidence.json` and `evidence.md`. It never relies on what the agent says:

- **Files** created, modified and deleted since the baseline, and those **outside the planned scope**. Build output
  (`public/_fellow/`) and, inside a git repository, whatever `.gitignore` excludes are left out.
- **Contracts** added, changed or removed: routes, pages, access rules, entities, events, permissions, roles, policies.
- **Migrations** included, and whether they are destructive.
- **Verification**: plan, everything `fellow check` reads (rules, types, linter, written secrets, the comparison with the database), tests.
- **Acceptance**: a criterion is `verified` only when every test it names exists and passes.
- **Warnings answered in the code** (`fellow:allow`) in the files of the task, each with the reason written there.
- **Risks** from the plan and detected ones, the warnings left in the files of the task among them; **approvals** required by the actual change; what was **not verified**.

The status is `complete` only when everything passes, every criterion is verified and every approval is recorded;
`awaiting-approval` when only approvals are missing; `incomplete` otherwise (exit code 1).

## Before an agent ends

In a new application, Claude Code and Antigravity do not end a turn that changed the project before Fellow checks it
([ADR 0060](adr/0060-what-an-agent-leaves-is-checked.md)). The hook that runs when the agent wants to end,
`fellow hook stop --check`, does three things:

1. **It checks what changed since the session began,** commits included, as the check of the project does: rules, types,
   linter, the queries against the database and the tests of what changed. It is as strict as the script in `package.json`.
2. **What does not pass goes back to the agent,** with the file, the line and the fix.
3. **It writes the Evidence Report of the task that is going on** (`fellow task:new`), and tells the person its status.

| When | What happens |
|---|---|
| Nothing changed since the session began, or this same content already passed | Nothing runs and nothing is said |
| Only documents changed | Only the documents are checked, as `fellow docs:check` does |
| It does not pass | The agent goes back, up to five times in a row while it keeps changing the project |
| The agent ends again with nothing changed | It ends, and the person reads what does not pass |
| What the agent may not solve: no database, a plan to finish, an approval to give | The person reads it, and the agent is not sent back |
| Subagents or workflows of the agent are still running | The check waits for them: it runs when the agent ends after them |
| The check takes longer than 240 seconds | The agent is told to run it by itself. `--limit <seconds>` changes the number. The `timeout` of the hook must be longer |

**What it does not know is who changed a file.** Everything that changed since the session began counts, and the agent is told
which files did not. When two sessions work in one folder, each one hears about the other: give each a branch in a
worktree of its own. What a person changes by hand is checked in the pipeline (`fellow make:ci`), as is the work of an agent
without hooks. The instructions of a new project ask those agents to run the check before they end.

In a project that exists it is off until somebody turns it on:

```bash
fellow agent:setup --gate --dry-run
fellow agent:setup --gate
```

Only `.claude/settings.json` and `.agents/hooks.json` change, and what you added to them stays. To turn it off, delete
`--check` from the command: `fellow upgrade` keeps your choice. What it has to remember is in `.fellow/local/`, out of git.

## Human approval

Actions: `migration.destructive`, `auth.change`, `entitlement.change`, `module.publish`, `module.uninstall`,
`deploy.production`, `tenant.cross`, `secrets`, `backup.restore`. Approvals are recorded in `.fellow/approvals.json`
(commit it) with the approver, the time, the reason and a digest of what was approved: editing an approved migration
invalidates the approval. When git leaves the marks of a merge in the file, keep the entries of both sides. Until it can be read, nothing in it counts
as approved.

| Action | What stops without it | Asked for |
|---|---|---|
| `migration.destructive` | `fellow migrate --allow-destructive` | always |
| `auth.change` | `fellow build`, when the code gives more access than somebody approved ([auth](auth.md#access-a-person-approved)); the evidence of a task | `approvals` in `app.ts`, which new applications have; a task, always |
| `deploy.production` | `fellow deploy` ([deployment](deployment.md#a-person-approves-the-deploy)) | `operations.deploy` in `app.ts` |
| `entitlement.change` | `fellow module:activate`, `fellow entitlement:grant` and the like ([modules](modules.md#lifecycle)) | `approvals` in `app.ts` |
| `module.publish`, `module.uninstall`, `tenant.cross`, `backup.restore` | `fellow module:publish`, `module:uninstall`, `tenant:export`, `restore` | always |
| `secrets` | `fellow apikey:create`, `apikey:rotate` and `apikey:revoke` in production or in a database of another computer ([auth](auth.md#service-api-keys-apikeybearer)). The hook asks before a tool changes or shows any other secret | always; the hook, in agents that have hooks |

When something waits, do not look for another way: tell the person what it is and which command approves it. Claude Code also
shows it to the person when the agent stops.

`fellow approve` records approvals interactively in a terminal and never through MCP or `--json`. It prints the
resolved target and reason, then asks `Approve? [y/N]: ` (default No — Enter cancels, `y`/`yes` approves). You can
invoke it in four ways:

- `fellow approve` (no arguments): finds every pending approval, of the access of the application and of active tasks, and
  prompts `[y/N]` for each one.
- `fellow approve <task>` (e.g. `fellow approve 53` or `fellow approve 0053`): resolves the unique task prefix, infers
  its pending approval(s) (such as `auth.change` or `migration.destructive`), and prompts `[y/N]`.
- `fellow approve <action> <target> [--reason "..."]`: explicitly approves a specific action and target (accepts short
  task prefixes for task-level actions and records the canonical full task id).
- `fellow approve list [--pending]` or `fellow approvals [--pending] [--all]`: read-only listing of pending and/or
  recorded approvals (works non-interactively and with `--json`, so agents can inspect what is waiting for a person).

This is a process control and an audit trail, not a security boundary against someone with shell access. The same holds for an agent: it runs as your OS user. The `PreToolUse` hook refuses the direct and common wrapped forms of
writing `.fellow/approvals.json` or running `fellow approve` (file tools, redirection, `tee`, `cp`, `sed -i`,
`sh -c`, `script -qc`, `bun run fellow`, env prefixes), but it reads command text: a script file, a variable or an
encoded command still gets through. Hooks are defense in depth, not a boundary, with or without them: run agents you do not watch in a container
or VM, and review `.fellow/approvals.json` in code review ([ADR 0038](adr/0038-harness-independent-guarantees-and-measured-agent-context.md)).
`fellow migrate --allow-destructive` refuses destructive migrations without a matching approval (FW-APPROVAL-001).

In an application without `approvals: ['auth.change']`, a task asks for `auth.change` by its files: whenever it changes
roles or policies, modifies or removes existing permissions or route/page access rules, edits `app.ts`, `modules/accounts/**`, `policies/**` or `*auth*`/`*session*`/`*policy*`
files, introduces or modifies non-test code that issues credentials or touches authentication boundaries (`signToken`,
`startSession`, `createApiKey`, `rotateApiKey`, `createOidcClient`, `createEdgeAuth`, `jwksBearer`, `userinfoBearer`,
`apiKeyBearer`, `buildIdentity`, `definePolicy`, `signature: 'external'`), or adds/modifies a route that calls a
service issuing credentials (`signToken`/`startSession`/`createApiKey`/`rotateApiKey`).

## Test orchestrator

- `fellow test --affected [--since <ref>]`: tests of modules changed according to git, and of every module that depends on them. A change outside the modules (`app.ts`, `src/`, `package.json`) runs every test. `fellow check` takes the same two options.
- `fellow test --task <id>`: the same, from the task baseline.
- `fellow test --failed`: rerun the files that failed last time. `--module <id>`, `--cases` for every test case.
- Categories: `code` (exit 1), `environment` (could not run, exit 3), `infrastructure` (a service failed during the run, exit 3).

## MCP

Two servers, for two moments.

**In an application: `fellow mcp`**, a Model Context Protocol server on stdio, run from the project directory. New
applications declare it in `.mcp.json`, which Claude Code and other clients read; `fellow upgrade` adds the file to
older ones. By hand: `bun fellow mcp` as the command, in the project directory.

| Tool | Does | Effect |
|---|---|---|
| `fellow_intel` | Active stack and project map; `module` limits it to one module | read |
| `fellow_plan_stack` | Interactive Stack Advisor: plain-language questions, `FW-STACK-*` validation, blueprint and evolution diff | read |
| `fellow_context` | Multilingual ranked search (`en`, `zh`, `de`, `ja`, `hi`, `fr`, `ru`, `it`, `pt`, `ko`, `es`); `pack` returns the places of each file that matter, with file and lines, within `budget` | read |
| `fellow_docs` | Framework docs of the installed version; without `topic`, lists topics | read |
| `fellow_knowledge` | What the application says about itself (`docs` and `contracts`) | read |
| `fellow_doctor` | Runtime, configuration, database, isolation, migrations | read |
| `fellow_check` | Validator, type checker (the application's TypeScript 7.1+, else `bun check`) and, with `tests` (optionally `affected`, and `aot` for machine code), the test suite | writes to the test database |
| `fellow_types` | The TypeScript compiler kept open. `check`: type errors of the project or of `files`, and of `proposed` contents that are not written yet. `inspect`: resolved types of a file's exports, route shapes, docs and `references` | read |
| `fellow_test` | Tests: `affected`, `failed`, `aot`, `task`, files | writes to the test database |
| `fellow_generate` | A `make:*` generator; only the plan unless `apply` | writes files |
| `fellow_migrate` | Pending migrations, non-destructive only; plan unless `apply` | writes to the database |
| `fellow_fix` | Mechanical fixes and missing imports, or `rename` of a declaration in every file; plan unless `apply` | writes files |
| `fellow_task_new`, `fellow_task_check`, `fellow_task_evidence` | Task plan and Evidence Report | writes `.fellow/tasks` |
| `fellow_errors`, `fellow_diagnose`, `fellow_queue_status` | Error groups, one failure explained, queues and workers | read |
| `fellow_dev_status` | Live `fellow dev` server health, rebuild/HMR counters and recent bundling/browser errors | read |
| `fellow_schema` | Read-only PostgreSQL 19 catalog introspection: tables, columns, indexes, foreign keys and RLS policies (metadata only) | read |
| `fellow_agent_check` | Validate `.agents/` rules frontmatter, skills, custom subagent tool allowlists, `hooks.json` schema, context budgets and docs drift | read |

The skills are offered as prompts. Approvals, tokens, API keys, backups, destructive migrations and forced overwrites are not
exposed. Every tool runs the CLI in its own process group:

- free text (queries, requests, ids) is passed after `--`, so it is never read as an option;
- a call that runs past `FELLOW_MCP_TIMEOUT_MS` (default 600000) or that the client cancels is stopped with what it
  started, and reported as `FW-MCP-001`;
- a result longer than `FELLOW_MCP_MAX_CHARS` (default 80000) is replaced by valid JSON with `truncated: true`, a
  `preview` and a `hint` on how to narrow the call;
- when the CLI fails before writing its result, the end of its output comes back with credentials in URLs masked.

Every result is the CLI's compact JSON object twice: as minified text (about 45% shorter than the indented one for a map or a schema, less for short answers; the same as `--json` in the CLI and `createMcpEndpoint` / WebMCP in `@fellowframework/ask`), and as
`structuredContent` for clients that read structured results. Each tool declares it in `outputSchema`: always `ok`,
`command` and `exitCode`, then what the command returns (`data`, `diagnostics`, or `truncated` and `preview`). The
server uses the official MCP TypeScript SDK v2; Fellow's tests drive it with clients of both SDK 1.x and 2.x
(protocol 2025-11-25).

Every call is logged to `.fellow/logs/mcp.jsonl`, also the ones refused before a command runs (`refused` says why: an
argument that is not the one of the tool, an option that agents may not use, a tool that does not exist); every CLI command
to `.fellow/logs/cli.jsonl` (`FELLOW_NO_LOG=1` disables it).

**Before a project exists: `https://fellow.run/mcp`**, a public, read-only server over Streamable HTTP, with no
sign-in, built with `createMcpEndpoint` from `@fellowframework/ask/mcp` (an application can serve its own the same
way: `fellow docs knowledge`). It searches and serves this documentation for the version published on the site, plans stacks and gives the commands to
start: `fellow_search_docs`, `fellow_get_doc`, `fellow_get_quickstart`, `fellow_plan_stack`, `fellow_plan_resource`,
`fellow_explain_exit_code`, `fellow_get_status`. In Claude Code:

```bash
claude mcp add --transport http fellow-docs https://fellow.run/mcp
```

## Types from the compiler

With TypeScript 7.1 or newer in the application, agents ask the compiler instead of reading files and guessing:

```bash
bun fellow inspect modules/records/routes/documents.create.ts --json   # the shapes the route accepts and returns
bun fellow inspect modules/records/services/routing.ts --symbol moveDocument --refs --json
```

`inspect` returns every export with its kind, line, resolved type and documentation; for a route, the TypeScript shapes
of `params`, `query`, `body` and `output` as the client sees them; for a schema, the type it produces; with `--refs`,
each file and line that uses the symbol. Long types are shortened unless `--full`.

Two changes are left to the compiler too:

```bash
bun fellow rename modules/records/entities/document.ts documentInputSchema documentEntrySchema --dry-run --json
bun fellow fix --json
```

- **`rename`** changes every use of what a file declares, in `.vue` files too (*Preview*). A member goes by its path: `Price.cents`. The types are checked with the new name first, and when one breaks nothing is written. `mentions` in the answer is where the old name is still written as text.
- **`fix`** writes an import that is missing, when only one place exports the name and it is not the inside of another module. `--no-types` skips it.

Over MCP the same compiler stays open for the whole session (`fellow_types`), so a question after the first costs
milliseconds. `action: "check"` with `proposed: [{ file, text }]` type checks contents that are **not written yet**
against the real project, and reports what they break in other files: an agent can try a signature change before making
it. Nothing is written, and the proposal is discarded after the answer.

| In `examples/records` (640 files in the program) | Time |
|---|---|
| `fellow_check` (a new process: rules and types) | 413 ms |
| `fellow_types` check, first call (opens the compiler) | 281 ms |
| `fellow_types` check of the whole project, later calls | 219 ms |
| `fellow_types` check of one file | 15 ms |
| `fellow_types` check of a proposed edit | 204 ms |
| `fellow_types` inspect | 27 ms |

Without TypeScript 7.1 the tool and the command answer `FW-ENV-008` and say what to install. `.astro` files
and `.vue` files are checked too, script and template, through content mappers that Bun runs. An application made before
1.0.0-beta.9 turns the one of Vue on (`fellow docs vue`); until then `fellow check` says how many files it left out
(`data.notTypeChecked.vue` in `--json`). Decision and measurements:
[ADR 0042](adr/0042-typescript-7-1-as-the-type-checker.md) and [ADR 0057](adr/0057-the-browser-side-is-checked-too.md).

## Context budget

`fellow agent:budget` estimates what the project puts in front of a coding agent before its first task, per
assistant found in the project: what loads in **every session** (the root instruction file with its `@` includes,
rules without a trigger, the name and description of each skill and subagent) and what loads **on demand** (scoped
rules, skill and subagent bodies). It also starts `fellow mcp` and asks for `tools/list`, as a client does on
connect, to measure the tool definitions (`--no-mcp` skips it). Tokens are estimated at four characters each, the
estimate `fellow context --pack` budgets with; `--json` returns every file and its share.

```text
$ fellow agent:budget            # a new `saas` app with every assistant
  claude       always   1.0K   on demand   5.1K
  antigravity  always   1.3K   on demand   6.0K
  codex        always    330   on demand      0
  fellow mcp     4.8K for 21 tools (declared in .mcp.json: upfront in clients that load every tool, deferred by Claude Code)
```

The MCP figure is an upper bound: clients that load every tool definition when they connect pay it in every
session, while Claude Code defers MCP tool definitions until they are needed (in a measured run, declaring
`fellow mcp` raised its starting context by about 250 tokens, not 4.4K). Every tool mirrors a CLI command with the
same compact JSON, so an agent that has a shell loses nothing by calling `bun fellow <command> --json` instead, and
in the benchmark agents did exactly that: with the server available they called it once in six tasks. Keep
`.mcp.json` for clients without a shell or when you prefer typed tool calls. The command measures and never fails: per-file limits
stay in `fellow agent:check` (`FW-AGENT-002`). It is not offered as an MCP tool, so measuring the context does not
grow it ([ADR 0038](adr/0038-harness-independent-guarantees-and-measured-agent-context.md)).

## Documentation drift

`fellow docs:check` verifies that the project docs, root instruction files, and `.agents/` rules/skills/subagents mention only existing commands, options, diagnostics and files;
`--framework` checks the framework docs and skills (run in Fellow's own test suite). `fellow agent:check` validates `.agents/` frontmatter, context budgets, subagent tools and `hooks.json` (`FW-AGENT-001`..`FW-AGENT-006`).

## Benchmark

`benchmarks/agent` in the Fellow repository: tasks on a reference application, judged by hidden acceptance tests,
the validator and the scope of the change, with metrics taken from the CLI logs. See its README. Retrieval
strategy (the opt-in `fellow context --semantic`, and what is still planned: contract-graph expansion and browser/OS
built-in embeddings): [ADR 0025](adr/0025-zero-install-semantic-search-strategy.md).
