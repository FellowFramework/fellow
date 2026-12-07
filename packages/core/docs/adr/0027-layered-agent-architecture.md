# ADR 0027 — Layered agent architecture (Rules, Skills, Hooks, Subagents, and Continuous Learning)

**Status:** accepted.

## Context

Early AI-assisted repositories relied on a single root instruction file (`AGENTS.md`, `CLAUDE.md`, or `GEMINI.md`). In real production codebases, a monolithic instruction file consistently breaks down in five structural ways:

1. **Context dilution and truncation:** Root instruction files load unconditionally on every turn (`always_on`). Modern agent runtimes enforce hard context limits (for example, 24,000 bytes per rule file and a 20,000-token aggregate rules budget). Packing database, frontend, documentation, security, and release instructions into one file wastes tokens on unrelated tasks and dilutes model attention.
2. **Probabilistic guidance vs. deterministic enforcement:** Prose instructions are advisory. Under long debugging loops, agents can still invoke Node/`npm` in a Bun-only repository, attempt to edit `.fellow/approvals.json` or an applied SQL migration, or stop without running verification. Deterministic lifecycle hooks (`PreToolUse`, `Stop`, `SessionStart`) are required for invariants that must never be violated.
3. **Conflating invariants with procedures:** Static constraints ("every tenant table forces RLS") belong in scoped rules, whereas multi-step workflows ("implement a feature end to end", "audit security") belong in progressive-disclosure skills (`SKILL.md`) with explicit negative triggers (`Don't use for...`) so skills do not over-trigger or crowd the customization budget.
4. **Single-context confirmation bias:** Having the same agent write code and review it inside one polluted conversation misses blind spots. Isolated custom subagents (`.agents/agents/*.md`) run in a clean context with least-privilege tool allowlists (read-only verifiers and security auditors cannot mutate source files).
5. **Silent configuration drift and knowledge decay:** Without schema checks, a missing frontmatter `trigger`, camelCase `alwaysOn`, unquoted `*` globs, nested subdirectories under `.agents/rules/`, or a misspelled tool name in `.agents/agents/*.md` causes silent rule drops or subagent hangs. Without a clean layered layout, session lessons captured via `/learn` accumulate back into a bloated `AGENTS.md`.

## Decision

Fellow adopts a **5-layer AI-agent-first architecture** scaffolded automatically by `fellow new` (when assistants are enabled), provisioned or refreshed via `fellow agent:setup` and `fellow upgrade`, enforced at runtime by `fellow hook`, and validated statically by `fellow agent:check`, `fellow check`, and `fellow docs:check`:

1. **Layer 1 — Lean Root Instructions + Modular Scoped Rules (`.agents/rules/*.md`):**
   - Root files (`AGENTS.md`, `CLAUDE.md`, `GEMINI.md`, `QWEN.md`) stay under ~35 lines: runtime/stack facts, progressive-disclosure commands, and pointers to `.agents/`. When linking `GEMINI.md` to a non-`AGENTS.md` primary file, Fellow emits Antigravity's native inline syntax `@[Project Instructions](<file>)`.
   - Domain invariants live in flat `.agents/rules/fellow-*.md` files with validated YAML frontmatter (`trigger: always_on`, `trigger: glob` with quoted patterns, or `trigger: model_decision` with concise `description`).
2. **Layer 2 — Progressive-Disclosure Skills (`.agents/skills/*/SKILL.md`):**
   - Official Fellow workflows (`fellow-architect`, `fellow-feature`, `fellow-fix`, `fellow-migration`, `fellow-page`, `fellow-review`, `fellow-docs`, `fellow-security`) declare third-person descriptions with explicit negative triggers and stay well within the 24 KB body / 1,024-character description limits.
3. **Layer 3 — Deterministic Lifecycle Hooks (`.agents/hooks.json` + `.claude/settings.json` + `fellow hook`):**
   - `fellow hook pre-tool` (`PreToolUse`) deterministically denies `fellow approve`, edits to `.fellow/approvals.json`, Node/`npm`/`npx`/`yarn`/`pnpm` commands, and raw private keys; and escalates (`force_ask` in Antigravity / `ask` in Claude Code) `--allow-destructive`, force-git, destructive SQL, `.env` edits, and edits to existing SQL migrations. It auto-detects Antigravity camelCase vs. Claude Code snake_case payloads (or accepts `--format antigravity|claude`) and emits each runtime's native JSON contract (`decision` vs. `hookSpecificOutput.permissionDecision`, returning `{}` on allow in Claude Code so normal user permission prompts remain intact).
   - `fellow hook stop` (`Stop`) checks `continuationActive`, `stop_hook_active`, and `executionNum` first (preventing infinite loops in both Antigravity and Claude Code), exits in milliseconds on clean workspaces, and blocks completion (`decision: "continue"` in Antigravity / `decision: "block"` in Claude Code) when modified files have architecture, agent-layer, or documentation errors.
   - `fellow hook session-start` (`SessionStart`) surfaces actionable `.agents/` or `.claude/` configuration errors without cluttering clean sessions.
   - `fellow hook` is strictly local and never exposed over MCP.
4. **Layer 4 — Isolated Custom Subagents (`.agents/agents/*.md` + `.claude/agents/*.md`):**
   - Fellow ships three specialized subagents with strict least-privilege tool allowlists for both Antigravity (`tools: [read_file, run_command, send_message]`) and Claude Code (`tools: [Read, Grep, Glob, Bash]` + `disallowedTools: [Write, Edit]`): `fellow-verifier`, `fellow-security-auditor`, and `fellow-docs-steward`.
5. **Layer 5 — Static Validation (`FW-AGENT-001..006`) & Continuous Learning (`/learn`):**
   - `fellow agent:check` (also integrated into `fellow check`, `fellow docs:check`, and read-only MCP tool `fellow_agent_check`) validates Antigravity `.agents/` and Claude Code `.claude/` rules, skills, custom subagent tool allowlists, and hook configs (`FW-AGENT-001`..`FW-AGENT-006`).
   - Session corrections captured with `/learn` (or manually) land in the appropriate scoped rule or skill and are verified immediately by `fellow agent:check`.

## Consequences

- Every new Fellow project starts with deterministic guardrails, scoped domain rules, verified skills, and isolated verification subagents — zero extra setup and zero fragile shell scripts.
- Fellow dogfoods the exact same 5-layer `.agents/` architecture in its own framework repository and documentation site.
- Existing projects adopt the layer incrementally with `bun fellow agent:setup --dry-run` and stay current across releases through `bun fellow upgrade`, which updates only Fellow-managed files while preserving custom team rules, skills, and agents.
