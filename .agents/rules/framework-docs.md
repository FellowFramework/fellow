---
trigger: glob
globs: "packages/core/docs/**/*.md, packages/cli/skills/**/*.md, README.md, CHANGELOG.md"
description: "Framework documentation, skills, and ADR standardization rules."
---

# Framework Documentation & ADR Rules

- All documentation, skills, ADRs, comments, and commit messages in this repository must be written in clear English.
- `packages/core/docs/` ships inside `@fellowframework/core` and drives `fellow docs`, `fellow context`, and `fellow.run/docs`. Update docs in the same change as code.
- Record non-trivial architectural decisions as numbered ADRs in `packages/core/docs/adr/NNNN-slug.md`.
- Every official skill in `packages/cli/skills/<name>/SKILL.md` must have single-line YAML frontmatter (`name`, `description`, `version`, `fellow`), a concise third-person `description` with an explicit negative trigger (`Don't use for...`), and stay well below 24,000 bytes.
- Never reference unimplemented CLI commands, flags, diagnostic IDs (`FW-*`), or exports; verify with `bun packages/cli/src/bin.ts docs:check --framework`.
