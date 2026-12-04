# records — guide for coding agents

This is a [Fellow Framework](https://fellow.run) application (Nitro + Bun + Vue + PostgreSQL).
Do not guess conventions: ask the CLI. Every command accepts `--json` and has stable exit codes.

## Start here

```bash
bun fellow help --json                       # every command, argument and option
bun fellow intel --json                      # map of the app: modules, routes, schemas, permissions, tables, tests
bun fellow context "<terms>" --pack --json   # minimal context for a task, with file and line origins
bun fellow docs agents                       # how tasks, evidence and approvals work
bun fellow skills                            # official workflows (fellow-feature, fellow-fix, ...)
```

An MCP server with the same operations: `bun fellow mcp` (stdio), already declared in `.mcp.json` for clients that read it.

## Workflow for any change (skill `fellow-feature`)

1. `bun fellow task:new "<request>"` — records a baseline and writes `.fellow/tasks/<id>/plan.json` with relevant context.
2. Fill in the plan: requirements, ambiguities (ask, then record the answer), scope, acceptance criteria with the tests that prove them. `bun fellow task:check <id>` until it is valid.
3. Generate, do not hand-write boilerplate: `bun fellow make:resource <module>.<entity> --fields ... --dry-run`, review, then run without `--dry-run`.
4. Business rules go in `modules/<module>/services`. Routes stay thin. Write the tests named in the plan, including negative cases.
5. `bun fellow migrate`, `bun fellow fix --dry-run`, `bun fellow check --tests`. Fix every error diagnostic.
6. `bun fellow task:evidence <id>` — report its status and `evidence.md`. A task is not done because code was written.

## Rules the validator enforces

- A module owns its tables (`<module>_` prefix) and migrations. Never query another module's tables.
- Import other modules only through `modules/<id>/public.ts`, and declare the dependency in the manifest.
- Every route declares `access` (a permission, `'authenticated'` or `'public'`), `tenant`, input schemas and an `output` schema.
- Tables with `tenant_id` must enable and force row-level security.
- Applied migrations are immutable. Destructive migrations need human approval (`--allow-destructive`).
- Pages (`definePage`) declare a `props` schema; their component lives in `modules/<module>/pages/`.
- Vue components never import server code; share schemas through `@fellowframework/core/contracts`.
- Roles and permissions are declared in the manifest; per-record rules go in policies (`make:policy`).
- The UI calls routes only through `api` from `src/fellow.gen.ts` (regenerate with `bun fellow types`).
- Keep behaviour local and explicit: small single-purpose files, no decorators or DI containers, no barrels outside `public.ts`, every service reached by a test (`bun fellow docs principles`).

## Requires human approval

A person records approvals with `fellow approve`; never try to approve or work around it.

Destructive data or schema changes, authentication/authorization changes, production deploys,
cross-tenant operations and anything touching secrets. Stop and ask.
