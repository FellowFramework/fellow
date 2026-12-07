---
name: fellow-review
description: Reviews a change in a Fellow application from verifiable evidence — scope, contracts, migrations, tests, risks and approvals — before merge. Don't use for fixing failing tests or deep security audits (use fellow-fix or fellow-security instead).
version: 1.0.0
fellow: ^1.0.0-alpha.0
---

# Review a change

## 1. Evidence

```bash
bun fellow task:evidence <id> --json
```

Without a task, use the affected tests and the validator:

```bash
bun fellow test --affected --json
bun fellow check --strict --json
```

## 2. Read critically

- `outOfScope`: files changed outside the plan. Each one needs a reason.
- `contracts`: changed or removed routes, events and permissions break clients and other modules.
- `migrations`: destructive statements, missing row-level security, edits to applied migrations.
- `acceptance`: every criterion proven by a passing test. A test that does not assert the behaviour is not proof.
- Negative tests exist: missing permission, other tenant, invalid input.
- `approvals`: pending approvals are listed; only a human grants them.
- Code shape (`bun fellow docs principles`): behaviour stays in its module, no new layers, wrappers or abstractions the task did not need, and comments explain why.

## 3. Report

List what is proven, what is not verified, and the decisions a human must take.
