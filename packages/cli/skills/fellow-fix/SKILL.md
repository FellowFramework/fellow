---
name: fellow-fix
description: Resolves failures reported by fellow check, fellow agent:check, or fellow test — architecture diagnostics, type errors and failing tests — without weakening rules. Don't use for new features or stack planning (use fellow-feature or fellow-architect instead).
version: 1.0.0
fellow: ^1.0.0-alpha.0
---

# Fix diagnostics and failing tests

## 1. Collect

```bash
bun fellow check --tests --affected --json
```

Each diagnostic has a stable `id`, `file`, `line`, `message` and `suggestion`. Read the rule with `bun fellow docs diagnostics`.
Exit code 3 means the environment is not ready: run `bun fellow doctor` and fix the environment, not the code.
For a live dev server failure (bundling, HMR, server or browser errors), check `bun fellow dev:status --errors --json`;
for live PostgreSQL 19 tables and RLS policies, inspect `bun fellow schema --json`.
For a failure in a running application (a request id, an error fingerprint, a dead job or a failed workflow), start with `bun fellow diagnose <id> --json`.

## 2. Apply mechanical fixes

```bash
bun fellow fix --dry-run --json
bun fellow fix
```

`fix` handles regenerated client types, undeclared permissions, row-level security on unapplied migrations and browser imports of server code, and writes an import that is missing when only one place exports the name. Everything else is reported as `skipped` with the reason.

To give a name another one, `bun fellow rename <file> <name> <new-name>` changes every use, in `.vue` too, and writes nothing when a type breaks.

## 3. Fix the rest by hand

- Never silence a rule by removing a check, an `access` declaration, a tenant requirement or a test.
- A failing test is evidence: fix the code unless the test is provably wrong, and say so.
- Applied migrations are immutable: add a new migration.

## 4. Confirm

```bash
bun fellow check --tests --json
bun fellow test --failed --json
```

Report each diagnostic you fixed and how.
