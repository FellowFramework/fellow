---
name: fellow-feature
description: Implements a business feature in a Fellow application end to end — plan, generate, implement, verify and report evidence. Don't use for pure schema-only migrations, documentation edits, or read-only code reviews (use fellow-migration, fellow-docs, or fellow-review instead).
version: 1.1.0
fellow: ^1.0.0-alpha.0
---

# Implement a feature

Do not edit files before step 3. A task is done when the Evidence Report says `complete`, not when the code is written.

## 1. Understand

```bash
bun fellow intel --module <id> --json
bun fellow task:new "<the request, verbatim>" --json
bun fellow context "<key terms>" --pack
```

`task:new` records a baseline and writes `.fellow/tasks/<id>/plan.json` with the most relevant elements under `$context`.
Read the pack: it has the files the request is about and the places in them that matter. Then open the ones you will change.
Do not read `baseline.json`: it is hashes for the CLI.

**Small change** (one module, no new contracts, nothing ambiguous): give the module and the test that will prove it,
and the plan is complete. Skip step 2 and go to step 3:

```bash
bun fellow task:new "<the request, verbatim>" --module <id> --test "<test name>" --json
```

## 2. Plan

Fill in `plan.json`:

- `requirements`: one per observable behaviour (`R1`, `R2`, ...).
- `ambiguities`: every question you cannot answer from the request or the code. Ask the requester; record the answer in `resolution`.
- `scope.items`: every module, entity, route, page, permission, role, migration, event, policy or notification added, modified or removed, with the framework ids.
- `steps`: the commands you will run (generators first).
- `risks`.
- `acceptance`: for each requirement, criteria with the **test names** that will prove them in `verifiedBy` (names as the
  test report shows them, or `*.test.ts` files; a script run by hand proves nothing to `task:evidence`).

```bash
bun fellow task:check <id> --json
```

Fix every diagnostic. Unresolved ambiguities block the task. Note `predictedApprovals`: tell the requester early.

## 3. Generate, then implement

Prefer generators to hand-written boilerplate. Always look at the plan first:

```bash
bun fellow make:resource <module>.<entity> --fields ... --dry-run
bun fellow make:resource <module>.<entity> --fields ...
```

Field types: `string`, `text`, `int`, `number`, `bool`, `uuid`, `timestamp`, `strings` and `uuids` (lists), `json`
(object or array); `?` makes a field nullable. A route guarded by a permission the module already has:
`make:route <module>.<resource>.<action> --permission <existing>`. A page is a component path: `make:page <module>/<Path>`.

Other generators: `make:module`, `make:entity`, `make:route`, `make:page`, `make:policy`, `make:event`, `make:notification`, `make:service`, `make:test`, `make:config`, `make:factory`, `make:middleware`, `make:search`, `make:isolation`, `make:contracts`, `make:job`, `make:workflow`, `make:schedule`, `make:channel`.

People look for rows by a name or a title: run `make:search <module>.<entity> --fields <first>,<other>` instead of writing an
`ilike`. It ignores accents and capital letters and uses an index under row-level security (`bun fellow docs database`).

Slow or external work goes to a job (`make:job --work delivery|collection|once`, `dispatch` inside the transaction); multi-step processes that wait for people or time are workflows,
with every side effect inside `ctx.step`. Handlers run at least once: make them idempotent. Read `bun fellow docs operations`.

Backup, alerts when something stops and the monthly ceiling on AI are `operations` in `app.ts`, not code of yours. Changing
them needs a human approval (`bun fellow docs operations`).

Before changing something other code uses, ask the compiler instead of reading files: `bun fellow inspect <file> --refs --json`
gives the resolved type of every export, the shapes a route accepts and returns, and each place it is used. Over MCP,
`fellow_types` with `proposed` checks an edit before it is written and names what it would break elsewhere.

Business rules go in `modules/<module>/services`. Routes stay thin. Write the tests named in `acceptance`, including negative cases (no permission, other tenant, invalid input).
Sensitive changes are audited (`audit: true` on the route, or `audit()` in the service); checks that depend on the record
(ownership, state) go in `authorize`. Keep the module's isolation test (`make:isolation`) passing: add seeds and bodies for new routes.
Keep its contract test (`make:contracts`) passing too: it calls each route with drawn values. A failure means the contract
accepts what the code cannot take: correct the contract or the code, and do not add the route to `skip`.

## 4. Verify

```bash
bun fellow migrate --dry-run
bun fellow migrate
bun fellow fix --dry-run
bun fellow check --tests --affected --json
bun fellow check --tests --json
```

Apply only the fixes you agree with (`bun fellow fix`). Repeat until `check` reports no errors.

## 5. Report

```bash
bun fellow task:evidence <id> --json
```

Report the status and the contents of `.fellow/tasks/<id>/evidence.md`: requirements met, files, contracts, migrations, tests, risks, approvals and what was not verified. If approvals are pending, a human runs `fellow approve`; never try to approve yourself.
