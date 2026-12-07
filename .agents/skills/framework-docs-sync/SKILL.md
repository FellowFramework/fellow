---
name: framework-docs-sync
description: Synchronizes Fellow Framework documentation, ADRs, manifest.json, and official CLI skills with zero drift verified by docs:check --framework and agent:check --strict. Don't use for runtime code refactoring without doc impact.
---

# Synchronize Framework Docs, Manifest, and Skills

## 1. Audit drift

```bash
bun packages/cli/src/bin.ts docs:check --framework --json
bun packages/cli/src/bin.ts agent:check --strict --json
bun --no-env-file test packages/core/tests/manifest.test.ts packages/cli/tests/mcp.test.ts
```

## 2. Update authoritative sources

- New or changed CLI commands/flags -> `packages/core/docs/cli.md`
- New `FW-*` diagnostic IDs -> `packages/core/docs/diagnostics.md`
- New MCP tools or templates -> `packages/core/manifest.json` and `packages/core/docs/agents.md`
- Architectural decisions -> `packages/core/docs/adr/NNNN-slug.md`
- Agent workflows -> `packages/cli/skills/<name>/SKILL.md` (with negative triggers)

## 3. Re-verify

Re-run all three commands in step 1 until every check passes with zero errors and zero warnings.
