---
paths:
  - "packages/core/docs/**/*.md"
  - "packages/cli/skills/**/*.md"
  - "README.md"
  - "CHANGELOG.md"
---

# Framework Documentation & ADR Rules

- Keep all documentation, ADRs, skills, and commit messages in clear English (zero internal server names or secrets).
- Update `packages/core/docs/` in the same change as code and record decisions in `packages/core/docs/adr/`.
- Diagnostic IDs (`FW-*`) and CLI exit codes are public API: never renumber; register new ones in `packages/core/docs/diagnostics.md`.
- Verify every change with `bun packages/cli/src/bin.ts docs:check --framework` and `bun packages/cli/src/bin.ts agent:check --strict`.
