---
name: fellow-migration
description: Changes the PostgreSQL 19 schema of a Fellow module safely — new immutable migration files, forced RLS tenant isolation, and human approval for destructive DDL. Don't use for read-only queries, seed factories, or route logic (use fellow-feature instead).
version: 1.0.0
fellow: ^1.0.0-alpha.0
---

# Change the schema

## Rules

- A module owns its tables (`<module>_` prefix). Never touch another module's tables.
- Applied migrations are immutable. Always add a new file: `modules/<module>/migrations/NNNN_description.sql`.
- Tables with `tenant_id` enable and force row-level security with the tenant isolation policy.
- Tables shared by every tenant are marked `-- fellow:global <table>` and justified in a comment.

## Steps

```bash
bun fellow schema --json
bun fellow migrate:status --json
bun fellow make:entity <module>.<entity> --fields ... --dry-run
bun fellow migrate --dry-run --json
```

For changes to existing tables, write the migration by hand, then:

```bash
bun fellow check --json
bun fellow migrate --dry-run --json
```

## Destructive changes

`drop`, `truncate`, `delete` without `where`, and column type changes are destructive. Prefer expand/contract:
add the new column, backfill, switch the code, and drop the old column in a later release.

A destructive migration needs a human: they review the file and run `fellow approve migration.destructive <file>`.
The approval is bound to the file content; editing the file afterwards invalidates it. Then `fellow migrate --allow-destructive`.
Never try to approve or bypass this yourself.
