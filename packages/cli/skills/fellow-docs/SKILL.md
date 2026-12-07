---
name: fellow-docs
description: Standardizes and verifies Fellow project documentation, ADRs, and .agents/ customization files with zero drift via fellow docs:check and fellow agent:check. Don't use for application business logic or SQL migrations (use fellow-feature or fellow-migration instead).
version: 1.0.0
fellow: ^1.0.0-alpha.0
---

# Standardize documentation and agent customizations

Use this skill whenever creating or updating `docs/`, ADRs (`docs/adr/`), `README.md`, root instruction files (`AGENTS.md`, `CLAUDE.md`, `GEMINI.md`, `QWEN.md`), or `.agents/` rules, skills, subagents, and hooks.

## 1. Check current state

```bash
bun fellow docs:check --json
bun fellow agent:check --json
```

Read any `FW-DOCS-*` or `FW-AGENT-*` diagnostics first. Never guess CLI flags, diagnostic IDs, or package exports: verify commands with `bun fellow help --json` and exports directly in code.

## 2. Place knowledge in the right layer

- **Root instruction file (`AGENTS.md` / `GEMINI.md` / `CLAUDE.md`):** keep under ~30 lines of project-wide invariants and progressive-disclosure commands.
- **Scoped rules (`.agents/rules/*.md`):** static invariants and constraints with valid YAML frontmatter (`trigger: always_on | model_decision | glob | manual`). Quote globs starting with `*`. Keep `.agents/rules/` flat unless `.agents/rules.json` exists.
- **Skills (`.agents/skills/<name>/SKILL.md`):** reusable multi-step procedures with concise `description` and negative triggers (`Don't use for...`).
- **ADRs (`docs/adr/NNNN-slug.md`):** record architectural trade-offs and status (`proposed`, `accepted`, `superseded`).
- **Astro sites:** derive version, packages, commands, and docs from `virtual:fellow` (`manifest`, `version`, `fill`) rather than hardcoding them.

## 3. Verify zero drift

```bash
bun fellow docs:check --json
bun fellow agent:check --strict --json
```

Both commands must exit `0` with zero errors before concluding.
