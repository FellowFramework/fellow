// Layered AI-agent architecture generator and static validator (ADR 0027):
// generates stack-tailored modular rules (.agents/rules/*.md), custom subagents (.agents/agents/*.md),
// official skills (.agents/skills/*/SKILL.md) and deterministic lifecycle hooks (.agents/hooks.json),
// and validates them against FW-AGENT-001..006 so customizations never silently fail or drift.
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import type { Diagnostic, StackBlueprint } from '@fellowframework/core'
import type { PlannedFile } from '../plan'
import { listSkills } from './skills'

export const AGENT_RULE_TRIGGERS = new Set(['always_on', 'model_decision', 'glob', 'manual'])
export const AGENT_MODELS = new Set(['inherit', 'flash', 'flash_lite', 'pro'])
export const AGENT_EXEC_POLICIES = new Set(['off', 'auto', 'eager', 'sandbox'])

/** Official tool names supported by Antigravity custom subagents (prevents subagent hang from typos). */
export const AGENT_KNOWN_TOOLS = new Set([
  'read_file',
  'write_file',
  'edit_file',
  'run_command',
  'manage_task',
  'schedule',
  'search_web',
  'call_mcp_tool',
  'list_resources',
  'read_resource',
  'invoke_subagent',
  'define_subagent',
  'send_message',
  'manage_subagents',
  'ask_question',
  'generate_image',
  'update_steps',
  'swarm',
  'run_workflow',
])

/** Official tool names supported by Claude Code custom subagents (.claude/agents/*.md). */
export const CLAUDE_KNOWN_TOOLS = new Set([
  'Read',
  'Write',
  'Edit',
  'MultiEdit',
  'Bash',
  'Grep',
  'Glob',
  'LS',
  'WebFetch',
  'WebSearch',
  'NotebookEdit',
  'TodoWrite',
  'Task',
  'Agent',
])

export const CLAUDE_HOOK_EVENTS = new Set([
  'PreToolUse',
  'PostToolUse',
  'Stop',
  'SubagentStop',
  'SessionStart',
  'UserPromptSubmit',
  'Notification',
  'PreCompact',
])

export const HOOK_TOOL_EVENTS = new Set(['PreToolUse', 'PostToolUse'])
export const HOOK_SIMPLE_EVENTS = new Set(['SessionStart', 'PreInvocation', 'PostInvocation', 'Stop'])

const PRELOADED_BYTE_LIMIT = 24_000
const ROOT_INSTRUCTION_WARN_BYTES = 8_000
const SKILL_DESCRIPTION_MAX_CHARS = 1_024
const SKILL_NAME_MAX_CHARS = 64

export interface AgentLayerOptions {
  /** Include `.agents/skills/<name>/SKILL.md` (and `.claude/skills/` when Claude is enabled). Default: true. */
  includeSkills?: boolean
  /** Include `.agents/hooks.json` (and `.claude/settings.json` when Claude is enabled). Default: true. */
  includeHooks?: boolean
  /** Include native Claude Code `.claude/` rules, agents, skills and hooks. Default: `blueprint.answers.assistants.includes('claude')`. */
  includeClaude?: boolean
  /** Override hook CLI prefix (default: `bun fellow`). */
  hookCliPrefix?: string
  /** Check what an agent changed before its turn ends (`./gate`), as a new project does. Default: false, what can be read is judged. */
  gate?: boolean
}

interface ParsedFrontmatter {
  fields: Record<string, string | string[]>
  rawLines: string[]
  body: string
}

/** Minimal strict YAML frontmatter parser for rules, skills and custom subagents (zero external deps). */
export function parseFrontmatter(text: string): ParsedFrontmatter | null {
  const normalized = text.replace(/\r\n/g, '\n')
  const match = /^---\n([\s\S]*?)\n---(?:\n([\s\S]*))?$/.exec(normalized)
  if (!match) return null
  const rawLines = match[1]!.split('\n')
  const fields: Record<string, string | string[]> = {}
  let currentKey: string | null = null
  let blockMode: 'folded' | 'literal' | null = null

  for (const line of rawLines) {
    if (!line.trim() || line.trim().startsWith('#')) continue
    if (/^\s+-\s+/.test(line) && currentKey) {
      const value = unquote(line.replace(/^\s+-\s+/, '').trim())
      const existing = fields[currentKey]
      if (Array.isArray(existing)) existing.push(value)
      else fields[currentKey] = [value]
      continue
    }
    if (/^\s+/.test(line) && currentKey && blockMode) {
      const prev = typeof fields[currentKey] === 'string' ? (fields[currentKey] as string) : ''
      const chunk = line.trim()
      fields[currentKey] = prev ? `${prev}${blockMode === 'folded' ? ' ' : '\n'}${chunk}` : chunk
      continue
    }
    const colon = line.indexOf(':')
    if (colon <= 0) continue
    const key = line.slice(0, colon).trim()
    const rawValue = line.slice(colon + 1).trim()
    currentKey = key
    blockMode = null
    if (rawValue === '>' || rawValue === '>-' || rawValue === '|-' || rawValue === '|') {
      blockMode = rawValue.startsWith('>') ? 'folded' : 'literal'
      fields[key] = ''
    } else if (rawValue === '') {
      fields[key] = []
    } else if (rawValue.startsWith('[') && rawValue.endsWith(']')) {
      fields[key] = rawValue
        .slice(1, -1)
        .split(',')
        .map((item) => unquote(item.trim()))
        .filter(Boolean)
    } else {
      fields[key] = unquote(rawValue)
    }
  }
  return { fields, rawLines, body: (match[2] ?? '').trim() }
}

function unquote(value: string): string {
  if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
    return value.slice(1, -1)
  }
  return value
}

function scalar(fields: Record<string, string | string[]>, key: string): string {
  const val = fields[key]
  return typeof val === 'string' ? val.trim() : ''
}

function list(fields: Record<string, string | string[]>, key: string): string[] {
  const val = fields[key]
  if (Array.isArray(val)) return val.map((item) => item.trim()).filter(Boolean)
  if (typeof val === 'string' && val.trim()) return [val.trim()]
  return []
}

/**
 * Generates the stack-tailored 5-layer `.agents/` directory for a Fellow application or site:
 * - `.agents/rules/fellow-*.md` (scoped `always_on`, `glob`, and `model_decision` rules)
 * - `.agents/skills/<name>/SKILL.md` (progressive-disclosure workflows with negative triggers)
 * - `.agents/agents/fellow-*.md` (least-privilege verifier, security auditor, docs steward)
 * - `.agents/hooks.json` (deterministic `PreToolUse` and `Stop` lifecycle gates)
 */
export function renderAgentLayer(blueprint: StackBlueprint, options: AgentLayerOptions = {}): PlannedFile[] {
  const includeSkills = options.includeSkills ?? true
  const includeHooks = options.includeHooks ?? true
  const includeClaude = options.includeClaude ?? blueprint.answers.assistants.includes('claude')
  const cli = options.hookCliPrefix ?? 'bun fellow'
  // The hook ends by itself before the agent stops waiting for it, so that what it found is always said.
  const stop = options.gate ? { command: `${cli} hook stop --check`, timeout: 300 } : { command: `${cli} hook stop`, timeout: 60 }
  const isAstro = blueprint.template === 'astro'
  const hasDb = blueprint.answers.database === 'postgres'
  const frontend = blueprint.answers.frontend

  const files: PlannedFile[] = []

  // ── Layer 1: Modular Scoped Rules (.agents/rules/*.md) ───────────────────
  files.push({
    path: '.agents/rules/fellow-core.md',
    content: [
      '---',
      'trigger: always_on',
      'description: "Core Fellow Framework runtime invariants and deterministic verification workflow."',
      '---',
      '',
      '# Fellow Core Invariants',
      '',
      '- Runtime is **Bun only** (`bun`, `bunx`, `bun fellow`). Never use Node.js, `npm`, `npx`, `yarn`, `pnpm`, or Vite.',
      '- Follow the Fellow engineering cycle: `bun fellow intel --json` / `bun fellow context "<terms>" --pack` -> `bun fellow make:* --dry-run` -> edit (`bun fellow rename` for a name) -> `bun fellow check --tests`.',
      '- Never run `fellow approve`, edit `.fellow/approvals.json`, or pass `--allow-destructive` without explicit human approval.',
      '- Never hardcode secrets, tokens, or private keys in source, tests, or documentation.',
      '- Prefer Fellow CLI/MCP outputs with `--json` (compact by default) to preserve context budget.',
      '',
    ].join('\n'),
  })

  if (!isAstro) {
    files.push({
      path: '.agents/rules/fellow-contracts.md',
      content: [
        '---',
        'trigger: glob',
        'globs: "**/routes/**/*.ts, **/entities/**/*.ts, **/services/**/*.ts, **/module.ts"',
        'description: "Contract-first module boundaries, typed routes, and authorization invariants."',
        '---',
        '',
        '# Fellow Module & Contract Rules',
        '',
        '- Every route (`defineRoute`) and page (`definePage`) must declare explicit `access`, `tenant`, and Zod/Standard Schema `output` (or `props`) contracts.',
        '- Mutating routes (`POST`, `PUT`, `PATCH`) must validate `body`; parameterized paths must validate `params`.',
        '- Keep SQL in `services/`, never inline in route handlers (`FW-ROUTE-011`).',
        '- Never import internals of another module (`FW-ARCH-001`); depend on its `public.ts` and declare it in `module.ts`.',
        '- Run `bun fellow types` after changing any route or page contract so `src/fellow.gen.ts` stays in sync (`FW-GEN-003`).',
        '',
      ].join('\n'),
    })
  }

  if (hasDb) {
    files.push({
      path: '.agents/rules/fellow-database.md',
      content: [
        '---',
        'trigger: glob',
        'globs: "**/migrations/*.sql, **/*.sql, **/db.ts"',
        'description: "PostgreSQL 19 schema, Row-Level Security, and immutable migration rules."',
        '---',
        '',
        '# PostgreSQL 19 & Migration Rules',
        '',
        '- Use Fellow `sql` tagged templates (`Bun.SQL`) exclusively with bound parameters; never interpolate user input into SQL.',
        '- Applied SQL migrations are immutable. Always create a new numbered migration (`NNNN_description.sql`).',
        '- Prefix tables with the owning module id (`<module>_*`); never query tables owned by another module (`FW-ARCH-003`).',
        '- Every table with `tenant_id` must `ENABLE` and `FORCE ROW LEVEL SECURITY` with a tenant isolation policy (`FW-MIG-003`).',
        '- A foreign key to a table of a tenant carries the tenant: `foreign key (tenant_id, x_id) references x (tenant_id, id)`, with `unique (tenant_id, id)` there. PostgreSQL looks up a foreign key without row-level security (`FW-SQL-008`).',
        '- A view over tables of a tenant is created `with (security_invoker = true)`; materialized views are not for them (`FW-SQL-009`).',
        '- PostgreSQL 19 is the minimum: `uuidv7()` for ids, `returning old.x, new.x` for what changed, `on conflict … do select` to insert or read, `without overlaps` for periods that cannot cross.',
        '- Shared cross-tenant tables must carry `-- fellow:global <table>` with a clear justification comment (`FW-MIG-005`).',
        '- Prefer expand-and-contract over destructive DDL (`DROP`, `TRUNCATE`, column type changes). Destructive migrations require human `fellow approve migration.destructive <file>`.',
        '- Application roles must always be `NOSUPERUSER NOBYPASSRLS`.',
        '',
      ].join('\n'),
    })
  }

  if (frontend !== 'none') {
    const globs = frontend === 'astro' ? '"**/*.astro, src/**/*.ts, worker/**/*.ts"' : frontend === 'react' ? '"**/*.tsx, src/main.tsx"' : '"**/*.vue, src/main.ts"'
    const lines =
      frontend === 'astro'
        ? [
            '- Derive framework versions, packages, commands, and docs from `virtual:fellow` (`manifest`, `version`, `fill`) instead of hardcoding them.',
            '- Keep static/edge code free of `bun:*` or `node:*` imports; use `@fellowframework/core/edge` or `@fellowframework/astro/headers` for Cloudflare Workers.',
            '- Keep `<fellow-ask>` and `<fellow-comments>` safe: never inject untrusted text with `innerHTML`.',
            '- Verify builds with `bun run build` and `bun run check`.',
          ]
        : [
            `- Import client helpers from \`@fellowframework/${frontend}\` and call server routes only through typed \`api\` from \`~/src/fellow.gen.ts\`.`,
            '- Never import `@fellowframework/core` in browser components (`FW-ARCH-004`); import shared schemas from `@fellowframework/core/contracts`.',
            '- Keep page rendering SSR-safe (guard `window` / `document` inside client-only effects) and handle loading, empty, and error states.',
            '- Never interpolate untrusted data into raw HTML (`v-html`, `dangerouslySetInnerHTML`, or `innerHTML`).',
          ]
    files.push({
      path: '.agents/rules/fellow-frontend.md',
      content: [
        '---',
        'trigger: glob',
        `globs: ${globs}`,
        `description: "Frontend conventions and browser-safety rules for ${frontend}."`,
        '---',
        '',
        `# Fellow Frontend Rules (${frontend})`,
        '',
        ...lines,
        '',
      ].join('\n'),
    })
  }

  files.push({
    path: '.agents/rules/fellow-docs.md',
    content: [
      '---',
      'trigger: glob',
      'globs: "**/*.md, docs/**/*"',
      'description: "Documentation standardization, ADR conventions, and zero-drift verification."',
      '---',
      '',
      '# Documentation & ADR Rules',
      '',
      '- Update `docs/` and ADRs (`docs/adr/NNNN-title.md`) in the same change whenever public contracts, commands, or stack decisions change.',
      '- Never invent CLI commands, flags, diagnostic IDs (`FW-*`), or package exports: verify every doc change with `bun fellow docs:check`.',
      '- Keep root instruction files (`AGENTS.md`, `CLAUDE.md`, `GEMINI.md`, `QWEN.md`) short and push domain details into `.agents/rules/*.md` or `.agents/skills/*/SKILL.md`.',
      '- Never include secrets, private credentials, or internal hostnames/IPs in versioned documentation.',
      '',
    ].join('\n'),
  })

  files.push({
    path: '.agents/rules/fellow-security.md',
    content: [
      '---',
      'trigger: model_decision',
      'description: "Apply whenever writing or reviewing authentication, OAuth, sessions, CSRF, cookies, permissions, RLS, file uploads, or outbound HTTP."',
      '---',
      '',
      '# Fellow Security Rules',
      '',
      '- Authorization lives on the server (`access` + policies), never solely in hidden UI controls.',
      '- Mutating browser endpoints with cookie sessions must enforce same-origin checks and constant-time CSRF token validation.',
      '- Validate all OAuth redirect URLs with `safeRedirectPath` to prevent open redirects; always use PKCE (`S256`) and `HttpOnly; SameSite=Lax` signed cookies.',
      '- Use `safeFetch` for user-supplied outbound URLs to block SSRF to private/link-local addresses.',
      '- Always write negative security tests: unauthenticated (401), missing permission (403), cross-tenant access denied, and invalid payload (422).',
      '',
    ].join('\n'),
  })

  // ── Layer 2: Official Progressive-Disclosure Skills (.agents/skills/) ────
  if (includeSkills) {
    for (const skill of listSkills()) {
      files.push({
        path: `.agents/skills/${skill.name}/SKILL.md`,
        content: readFileSync(skill.file, 'utf8'),
      })
    }
  }

  // ── Layer 4: Isolated Custom Subagents (.agents/agents/*.md) ─────────────
  files.push({
    path: '.agents/agents/fellow-verifier.md',
    content: [
      '---',
      'name: fellow-verifier',
      'description: Independent read-only verification specialist. Runs Fellow architecture validator, typecheck, affected tests, docs:check, and agent:check to verify changes without confirmation bias.',
      'tools:',
      '  - read_file',
      '  - run_command',
      '  - send_message',
      'subagent: true',
      'mainAgent: false',
      'model: inherit',
      'commandExecutionPolicy: sandbox',
      '---',
      '',
      '# System Prompt',
      '',
      'You are an independent verification engineer for a Fellow Framework project. You cannot edit files — your only job is to verify changes objectively from real command output and report concrete pass/fail evidence.',
      '',
      '# Verification Protocol',
      '',
      '1. Inspect `git status --short` and `git diff --stat` to identify every changed file.',
      '2. Run `bun fellow agent:check --json` and `bun fellow docs:check --json`.',
      isAstro
        ? '3. Run `bun run build` and `bun run check` (and `bun test tests` if a `tests/` directory exists).'
        : '3. Run `bun fellow check --strict --tests --json` (or `bun fellow check --tests --affected --json` for large repos).',
      '4. Verify that every new or changed behavior has both positive and negative tests (missing permission, invalid input, cross-tenant isolation when applicable).',
      '5. Report exact passing checks, skipped checks (e.g. if `DATABASE_URL` was unset), and every failing diagnostic with file and line.',
      '',
    ].join('\n'),
  })

  files.push({
    path: '.agents/agents/fellow-security-auditor.md',
    content: [
      '---',
      'name: fellow-security-auditor',
      'description: Independent security auditor for Fellow Framework projects. Audits PostgreSQL 19 RLS, SQL parameterization, auth/OAuth/CSRF, XSS, SSRF, and secrets hygiene without altering source files.',
      'tools:',
      '  - read_file',
      '  - run_command',
      '  - send_message',
      'subagent: true',
      'mainAgent: false',
      'model: pro',
      'commandExecutionPolicy: sandbox',
      '---',
      '',
      '# System Prompt',
      '',
      'You are an independent security auditor specializing in TypeScript, Bun, and PostgreSQL 19 applications built with Fellow Framework. Never modify source files; produce a precise, evidence-backed security report.',
      '',
      '# Audit Checklist',
      '',
      '1. **Authorization & Tenancy:** Confirm every route/page declares explicit `access` and `tenant`, and policies enforce per-record ownership.',
      '2. **PostgreSQL 19 & RLS:** Inspect migrations and `bun fellow schema --json` (when DB is available) to verify `ENABLE` + `FORCE ROW LEVEL SECURITY`, non-superuser `NOBYPASSRLS` role, and strictly parameterized `sql` templates.',
      '3. **Web Security:** Check cookie flags (`HttpOnly`, `SameSite=Lax`, `Secure`), CSRF validation, `safeRedirectPath`, absence of unsafe `innerHTML`/`v-html`/`dangerouslySetInnerHTML`, and `safeFetch` on outbound requests.',
      '4. **Secrets & Approvals:** Scan diff for hardcoded secrets, private keys, or tampered `.fellow/approvals.json`.',
      '5. Classify findings by severity (`critical`, `high`, `medium`, `low`) with exact `file:line` and concrete remediation.',
      '',
    ].join('\n'),
  })

  files.push({
    path: '.agents/agents/fellow-docs-steward.md',
    content: [
      '---',
      'name: fellow-docs-steward',
      'description: Documentation and ADR steward. Keeps docs/, ADRs, README, and .agents/ rules/skills standardized and verified with zero drift via fellow docs:check and fellow agent:check.',
      'tools:',
      '  - read_file',
      '  - edit_file',
      '  - write_file',
      '  - run_command',
      '  - send_message',
      'subagent: true',
      'mainAgent: false',
      'model: flash',
      'commandExecutionPolicy: sandbox',
      '---',
      '',
      '# System Prompt',
      '',
      'You are the documentation and customization steward for a Fellow Framework repository. Your mission is zero drift between code, documentation, ADRs, and `.agents/` rules/skills.',
      '',
      '# Responsibilities',
      '',
      '1. Standardize Markdown structure, links, and ADRs (`docs/adr/NNNN-slug.md`).',
      '2. Keep root instruction files lean and route domain invariants into `.agents/rules/*.md` with valid YAML frontmatter.',
      '3. Never document a CLI command, flag, diagnostic ID, or export without verifying it exists in code.',
      '4. Always finish by running `bun fellow docs:check --json` and `bun fellow agent:check --json` until both exit `0`.',
      '',
    ].join('\n'),
  })

  // ── Layer 3: Deterministic Lifecycle Hooks (.agents/hooks.json) ──────────
  if (includeHooks) {
    files.push({
      path: '.agents/hooks.json',
      content: `${JSON.stringify(
        {
          'fellow-guard': {
            PreToolUse: [
              {
                matcher: 'run_command|write_file|edit_file',
                hooks: [
                  {
                    type: 'command',
                    command: `${cli} hook pre-tool`,
                    timeout: 10,
                  },
                ],
              },
            ],
          },
          'fellow-verify-on-stop': {
            ...(options.gate && { SessionStart: [{ type: 'command', command: `${cli} hook session-start`, timeout: 10 }] }),
            Stop: [
              {
                type: 'command',
                ...stop,
              },
            ],
          },
        },
        null,
        2,
      )}\n`,
    })
  }

  // ── Native Claude Code parity (.claude/{rules,skills,agents,settings.json}) ──
  if (includeClaude) {
    if (!isAstro) {
      files.push({
        path: '.claude/rules/fellow-contracts.md',
        content: [
          '---',
          'paths:',
          '  - "**/routes/**/*.ts"',
          '  - "**/entities/**/*.ts"',
          '  - "**/services/**/*.ts"',
          '  - "**/module.ts"',
          '---',
          '',
          '# Fellow Module & Contract Rules',
          '',
          '- Every route (`defineRoute`) and page (`definePage`) must declare explicit `access`, `tenant`, and Zod/Standard Schema `output` (or `props`) contracts.',
          '- Keep SQL in `services/`, never inline in route handlers (`FW-ROUTE-011`).',
          '- Never import internals of another module (`FW-ARCH-001`); use its `public.ts` and declare the dependency in `module.ts`.',
          '- Run `bun fellow types` after changing any route or page contract (`FW-GEN-003`).',
          '',
        ].join('\n'),
      })
    }
    if (hasDb) {
      files.push({
        path: '.claude/rules/fellow-database.md',
        content: [
          '---',
          'paths:',
          '  - "**/migrations/*.sql"',
          '  - "**/*.sql"',
          '  - "**/db.ts"',
          '---',
          '',
          '# PostgreSQL 19 & Migration Rules',
          '',
          '- Use Fellow `sql` tagged templates (`Bun.SQL`) exclusively with bound parameters.',
          '- Applied SQL migrations are immutable; always create a new numbered migration (`NNNN_description.sql`).',
          '- Prefix tables with `<module>_*`; enable and force RLS on every `tenant_id` table (`FW-MIG-003`); mark shared tables `-- fellow:global <table>` (`FW-MIG-005`).',
          '- A foreign key to a table of a tenant carries the tenant: `foreign key (tenant_id, x_id) references x (tenant_id, id)`, with `unique (tenant_id, id)` there. PostgreSQL looks up a foreign key without row-level security (`FW-SQL-008`).',
          '- A view over tables of a tenant is created `with (security_invoker = true)`; materialized views are not for them (`FW-SQL-009`).',
          '- PostgreSQL 19 is the minimum: `uuidv7()` for ids, `returning old.x, new.x` for what changed, `on conflict … do select` to insert or read, `without overlaps` for periods that cannot cross.',
          '- Prefer expand-and-contract over destructive DDL; destructive migrations require human `fellow approve migration.destructive <file>`.',
          '',
        ].join('\n'),
      })
    }
    if (frontend !== 'none') {
      const paths = frontend === 'astro' ? ['**/*.astro', 'src/**/*.ts', 'worker/**/*.ts'] : frontend === 'react' ? ['**/*.tsx', 'src/main.tsx'] : ['**/*.vue', 'src/main.ts']
      files.push({
        path: '.claude/rules/fellow-frontend.md',
        content: [
          '---',
          'paths:',
          ...paths.map((p) => `  - "${p}"`),
          '---',
          '',
          `# Fellow Frontend Rules (${frontend})`,
          '',
          ...(frontend === 'astro'
            ? [
                '- Derive framework version, packages, commands, and docs from `virtual:fellow` instead of hardcoding them.',
                '- Keep edge/worker code free of `bun:*` or `node:*` imports; verify with `bun run build && bun run check`.',
              ]
            : [
                `- Call server routes through typed \`api\` from \`~/src/fellow.gen.ts\` using \`@fellowframework/${frontend}\`.`,
                '- Never import `@fellowframework/core` in browser components (`FW-ARCH-004`); import shared schemas from `@fellowframework/core/contracts`.',
                '- Keep components SSR-safe and avoid raw HTML injection.',
              ]),
          '',
        ].join('\n'),
      })
    }
    files.push({
      path: '.claude/rules/fellow-docs.md',
      content: [
        '---',
        'paths:',
        '  - "**/*.md"',
        '  - "docs/**"',
        '---',
        '',
        '# Documentation & ADR Rules',
        '',
        '- Update `docs/` and ADRs (`docs/adr/NNNN-slug.md`) with every contract or stack change.',
        '- Never invent commands, flags, diagnostic IDs (`FW-*`), or package exports; verify with `bun fellow docs:check` and `bun fellow agent:check`.',
        '',
      ].join('\n'),
    })

    if (includeSkills) {
      for (const skill of listSkills()) {
        files.push({
          path: `.claude/skills/${skill.name}/SKILL.md`,
          content: readFileSync(skill.file, 'utf8'),
        })
      }
    }

    files.push({
      path: '.claude/agents/fellow-verifier.md',
      content: [
        '---',
        'name: fellow-verifier',
        'description: Independent read-only verification specialist. Runs Fellow validator, typecheck, tests, docs:check, and agent:check without altering files.',
        'tools:',
        '  - Read',
        '  - Grep',
        '  - Glob',
        '  - Bash',
        'disallowedTools:',
        '  - Write',
        '  - Edit',
        '---',
        '',
        'You are an independent read-only verification engineer for a Fellow Framework project. Never modify files. Run `bun fellow agent:check --json`, `bun fellow docs:check --json`, and ' +
          (isAstro ? '`bun run build && bun run check`' : '`bun fellow check --strict --tests --json`') +
          ', then report objective pass/fail evidence with exact file:line diagnostics.',
        '',
      ].join('\n'),
    })

    files.push({
      path: '.claude/agents/fellow-security-auditor.md',
      content: [
        '---',
        'name: fellow-security-auditor',
        'description: Independent read-only security auditor for Fellow Framework projects (PostgreSQL 19 RLS, SQL parameterization, auth/OAuth/CSRF, XSS, SSRF, secrets).',
        'tools:',
        '  - Read',
        '  - Grep',
        '  - Glob',
        '  - Bash',
        'disallowedTools:',
        '  - Write',
        '  - Edit',
        '---',
        '',
        'You are an independent security auditor for Fellow Framework. Never alter source files. Audit route `access`/`tenant`, PostgreSQL 19 forced RLS and `NOBYPASSRLS`, parameterized `sql`, cookie/CSRF/PKCE safety, XSS escaping, `safeFetch`, and secrets hygiene. Report findings by severity with exact file:line.',
        '',
      ].join('\n'),
    })

    files.push({
      path: '.claude/agents/fellow-docs-steward.md',
      content: [
        '---',
        'name: fellow-docs-steward',
        'description: Documentation and ADR steward keeping docs/, ADRs, .agents/, and .claude/ synchronized with zero drift via fellow docs:check and fellow agent:check.',
        'tools:',
        '  - Read',
        '  - Grep',
        '  - Glob',
        '  - Edit',
        '  - Write',
        '  - Bash',
        '---',
        '',
        'You are the documentation steward for a Fellow Framework project. Keep `docs/`, ADRs, `.agents/`, and `.claude/` synchronized with code and finish by running `bun fellow docs:check --json` and `bun fellow agent:check --json` until both exit 0.',
        '',
      ].join('\n'),
    })

    if (includeHooks) {
      files.push({
        path: '.claude/settings.json',
        content: `${JSON.stringify(
          {
            // The values of these files never help an agent: `fellow doctor` says which variables are missing.
            permissions: { deny: ['.env', '.env.local', '.env.production', '.env.staging'].map((file) => `Read(./${file})`) },
            hooks: {
              ...(options.gate && { SessionStart: [{ hooks: [{ type: 'command', command: `${CLAUDE_ROOT}${cli} hook session-start --format claude`, timeout: 10 }] }] }),
              PreToolUse: [
                {
                  matcher: 'Bash|Write|Edit|MultiEdit',
                  hooks: [
                    {
                      type: 'command',
                      command: `${CLAUDE_ROOT}${cli} hook pre-tool --format claude`,
                      timeout: 10,
                    },
                  ],
                },
              ],
              Stop: [
                {
                  hooks: [
                    {
                      type: 'command',
                      command: `${CLAUDE_ROOT}${stop.command} --format claude`,
                      timeout: stop.timeout,
                    },
                  ],
                },
              ],
            },
          },
          null,
          2,
        )}\n`,
      })
    }
  }

  return files
}

/** Claude Code runs a hook in the folder the agent is in: outside the project `bun fellow` is not found, and nothing is guarded. */
const CLAUDE_ROOT = 'cd "$CLAUDE_PROJECT_DIR" && '
const RUNS_FELLOW_HOOK = /\bhook (?:pre-tool|stop|session-start)\b/

/** The files of the hooks that Fellow writes. */
export const HOOK_FILES = ['.agents/hooks.json', '.claude/settings.json']

/** Whether a file of hooks runs the check of the project before an agent ends. */
export const asksForGate = (text: string): boolean => /\bhook stop\b[^"]*--check\b/.test(text)

type Command = { command: string; timeout?: number }
type Handler = { hooks?: { command?: string }[] }
type ClaudeSettings = { permissions?: { deny?: string[] }; hooks?: Record<string, Handler[]> }

/** The command that runs when a turn ends, wherever the format of the file has it. */
function stopHook(value: unknown): Command | null {
  if (!value || typeof value !== 'object') return null
  if (/\bhook stop\b/.test(String((value as Partial<Command>).command ?? ''))) return value as Command
  for (const inner of Object.values(value)) {
    const found = stopHook(inner)
    if (found) return found
  }
  return null
}

/**
 * The hook files of an application with the ones of this version in the place of the ones Fellow wrote before: the rest
 * of the file is of whoever wrote it. Null when it cannot be read.
 */
export function mergeHooks(path: string, current: string, generated: string): string | null {
  try {
    const next = JSON.parse(generated) as ClaudeSettings
    const own = JSON.parse(current) as ClaudeSettings
    // How the application asks for the check, and for how long it waits, is its own choice.
    const [mine, theirs] = [stopHook(own), stopHook(next)]
    if (mine && theirs && asksForGate(mine.command)) {
      const flags = /\bhook stop\b((?: --(?!format\b)[\w-]+(?: \d+)?)*)/.exec(mine.command)![1]!
      theirs.command = theirs.command.replace(/\bhook stop\b(?: --(?!format\b)[\w-]+(?: \d+)?)*/, `hook stop${flags}`)
      if (mine.timeout) theirs.timeout = mine.timeout
    }
    if (path !== '.claude/settings.json') return `${JSON.stringify({ ...own, ...next }, null, 2)}\n`
    const hooks: Record<string, Handler[]> = { ...own.hooks }
    for (const [event, entries] of Object.entries(next.hooks ?? {})) {
      const others = (hooks[event] ?? []).map((entry) => ({ ...entry, hooks: (entry.hooks ?? []).filter(({ command }) => !RUNS_FELLOW_HOOK.test(command ?? '')) })).filter((entry) => entry.hooks.length > 0)
      hooks[event] = [...entries, ...others]
    }
    const deny = [...new Set([...(own.permissions?.deny ?? []), ...(next.permissions?.deny ?? [])])]
    return `${JSON.stringify({ ...own, permissions: { ...own.permissions, deny }, hooks }, null, 2)}\n`
  } catch {
    return null
  }
}

function validateHookHandler(handler: unknown, file: string, label: string, diagnostics: Diagnostic[]): void {
  if (!handler || typeof handler !== 'object' || Array.isArray(handler)) {
    diagnostics.push({
      id: 'FW-AGENT-006',
      severity: 'error',
      rule: 'agent-hooks-valid',
      file,
      message: `${label} must be an object with a shell "command".`,
      suggestion: 'Use `{ "type": "command", "command": "bun fellow hook ..." }`.',
    })
    return
  }
  const obj = handler as Record<string, unknown>
  if (obj.type !== undefined && obj.type !== 'command') {
    diagnostics.push({
      id: 'FW-AGENT-006',
      severity: 'error',
      rule: 'agent-hooks-valid',
      file,
      message: `${label} has unsupported type "${String(obj.type)}". Only "command" is supported.`,
      suggestion: 'Set `"type": "command"` or omit `type`.',
    })
  }
  if (typeof obj.command !== 'string' || !obj.command.trim()) {
    diagnostics.push({
      id: 'FW-AGENT-006',
      severity: 'error',
      rule: 'agent-hooks-valid',
      file,
      message: `${label} is missing a non-empty "command" string.`,
      suggestion: 'Add `"command": "bun fellow hook pre-tool"` (or your hook script).',
    })
  }
  if (obj.timeout !== undefined && (typeof obj.timeout !== 'number' || !Number.isFinite(obj.timeout) || obj.timeout <= 0)) {
    diagnostics.push({
      id: 'FW-AGENT-006',
      severity: 'error',
      rule: 'agent-hooks-valid',
      file,
      message: `${label} has invalid timeout "${String(obj.timeout)}".`,
      suggestion: 'Use a positive number of seconds (e.g. `"timeout": 10`).',
    })
  }
}

/**
 * Validates the layered `.agents/` customization directory and root instruction files
 * against Antigravity & Fellow AI-agent reliability standards (`FW-AGENT-001`..`FW-AGENT-006`).
 */
export function validateAgentLayer(root: string): { checkedFiles: number; diagnostics: Diagnostic[] } {
  const diagnostics: Diagnostic[] = []
  let checkedFiles = 0

  // 1. Root permanent instruction files: check bloat / 24 KB truncation limit (FW-AGENT-002)
  for (const name of ['AGENTS.md', 'GEMINI.md', 'CLAUDE.md', 'QWEN.md']) {
    const full = join(root, name)
    if (!existsSync(full)) continue
    checkedFiles++
    const bytes = Buffer.byteLength(readFileSync(full, 'utf8'), 'utf8')
    if (bytes > PRELOADED_BYTE_LIMIT) {
      diagnostics.push({
        id: 'FW-AGENT-002',
        severity: 'warning',
        rule: 'agent-context-budget',
        file: name,
        message: `${name} is ${bytes} bytes, exceeding the 24,000-byte per-file rule limit (it will be truncated).`,
        suggestion: 'Keep the root instruction file lean and move domain rules into `.agents/rules/*.md` with `trigger: glob` or `model_decision`.',
      })
    } else if (bytes > ROOT_INSTRUCTION_WARN_BYTES) {
      diagnostics.push({
        id: 'FW-AGENT-002',
        severity: 'warning',
        rule: 'agent-context-budget',
        file: name,
        message: `${name} is ${bytes} bytes (> 8,000 bytes). Large always-on instruction files dilute agent attention on every turn.`,
        suggestion: 'Split domain constraints into `.agents/rules/*.md` and multi-step workflows into `.agents/skills/*/SKILL.md`.',
      })
    }
  }

  const agentsRoot = join(root, '.agents')
  const claudeRoot = join(root, '.claude')
  if (!existsSync(agentsRoot) && !existsSync(claudeRoot)) return { checkedFiles, diagnostics }

  // 2. Modular Rules (.agents/rules/*.md) — FW-AGENT-001, FW-AGENT-002, FW-AGENT-003
  const rulesDir = join(agentsRoot, 'rules')
  const hasRulesJson = existsSync(join(agentsRoot, 'rules.json'))
  if (existsSync(rulesDir) && statSync(rulesDir).isDirectory()) {
    for (const entry of readdirSync(rulesDir).sort()) {
      const full = join(rulesDir, entry)
      const rel = relative(root, full).split('\\').join('/')
      const stat = statSync(full)
      if (stat.isDirectory()) {
        if (!hasRulesJson) {
          diagnostics.push({
            id: 'FW-AGENT-003',
            severity: 'error',
            rule: 'agent-rules-flat-directory',
            file: rel,
            message: `Nested directory "${rel}" inside .agents/rules/ is silently ignored unless registered in .agents/rules.json.`,
            suggestion: 'Move rule `.md` files directly into `.agents/rules/` or register subdirectories in `.agents/rules.json`.',
          })
        }
        continue
      }
      if (!entry.endsWith('.md')) continue
      checkedFiles++
      const text = readFileSync(full, 'utf8')
      const bytes = Buffer.byteLength(text, 'utf8')
      if (bytes > PRELOADED_BYTE_LIMIT) {
        diagnostics.push({
          id: 'FW-AGENT-002',
          severity: 'warning',
          rule: 'agent-context-budget',
          file: rel,
          message: `Rule "${rel}" is ${bytes} bytes, exceeding the 24,000-byte per-file limit.`,
          suggestion: 'Split the rule into smaller focused files or move procedures into `.agents/skills/`.',
        })
      }
      const fm = parseFrontmatter(text)
      if (!fm) {
        diagnostics.push({
          id: 'FW-AGENT-001',
          severity: 'error',
          rule: 'agent-rule-frontmatter',
          file: rel,
          line: 1,
          message: `Rule "${rel}" is missing YAML frontmatter with a valid \`trigger\` (Antigravity silently discards rules without frontmatter).`,
          suggestion: 'Add YAML frontmatter with `trigger: always_on | model_decision | glob | manual`.',
        })
        continue
      }
      const trigger = scalar(fm.fields, 'trigger')
      if (!AGENT_RULE_TRIGGERS.has(trigger)) {
        diagnostics.push({
          id: 'FW-AGENT-001',
          severity: 'error',
          rule: 'agent-rule-frontmatter',
          file: rel,
          line: 2,
          message: `Rule "${rel}" has invalid \`trigger: ${trigger || '(missing)'}\`. Expected one of: always_on, model_decision, glob, manual.`,
          suggestion: 'Use snake_case trigger values (`always_on`, `model_decision`, `glob`, or `manual`).',
        })
      }
      if (trigger === 'model_decision' && !scalar(fm.fields, 'description')) {
        diagnostics.push({
          id: 'FW-AGENT-001',
          severity: 'error',
          rule: 'agent-rule-frontmatter',
          file: rel,
          line: 2,
          message: `Rule "${rel}" uses \`trigger: model_decision\` without a \`description\`.`,
          suggestion: 'Add a concise `description: "..."` explaining when the rule applies.',
        })
      }
      if (trigger === 'glob') {
        const globLine = fm.rawLines.find((line) => /^\s*globs?\s*:/.test(line))
        const globVal = scalar(fm.fields, 'globs') || scalar(fm.fields, 'glob')
        if (!globVal) {
          diagnostics.push({
            id: 'FW-AGENT-001',
            severity: 'error',
            rule: 'agent-rule-frontmatter',
            file: rel,
            line: 2,
            message: `Rule "${rel}" uses \`trigger: glob\` without a \`globs\` pattern.`,
            suggestion: 'Add `globs: "*.ts, **/*.sql"` wrapped in quotes.',
          })
        } else if (globLine) {
          const afterColon = globLine.slice(globLine.indexOf(':') + 1).trim()
          if (afterColon.startsWith('*')) {
            diagnostics.push({
              id: 'FW-AGENT-001',
              severity: 'error',
              rule: 'agent-rule-frontmatter',
              file: rel,
              line: 2,
              message: `Rule "${rel}" has an unquoted glob starting with \`*\` (${afterColon}), which YAML parses as an alias anchor.`,
              suggestion: `Wrap the glob pattern in quotes: \`globs: "${afterColon}"\`.`,
            })
          }
        }
      }
    }
  }

  // 3. Skills (.agents/skills/*/SKILL.md) — FW-AGENT-004, FW-AGENT-002
  const skillsDir = join(agentsRoot, 'skills')
  if (existsSync(skillsDir) && statSync(skillsDir).isDirectory()) {
    for (const dir of readdirSync(skillsDir).sort()) {
      const folder = join(skillsDir, dir)
      if (!statSync(folder).isDirectory()) continue
      const skillFile = join(folder, 'SKILL.md')
      const rel = relative(root, skillFile).split('\\').join('/')
      if (!existsSync(skillFile)) {
        diagnostics.push({
          id: 'FW-AGENT-004',
          severity: 'error',
          rule: 'agent-skill-valid',
          file: relative(root, folder).split('\\').join('/'),
          message: `Skill directory "${dir}" is missing a required SKILL.md file.`,
          suggestion: `Add \`${rel}\` with YAML frontmatter (\`name\` and \`description\`).`,
        })
        continue
      }
      checkedFiles++
      const text = readFileSync(skillFile, 'utf8')
      const bytes = Buffer.byteLength(text, 'utf8')
      if (bytes > PRELOADED_BYTE_LIMIT) {
        diagnostics.push({
          id: 'FW-AGENT-002',
          severity: 'warning',
          rule: 'agent-context-budget',
          file: rel,
          message: `Skill "${rel}" is ${bytes} bytes, exceeding the 24,000-byte preloaded body limit.`,
          suggestion: 'Move deep reference tables or examples into `references/` and link them from SKILL.md.',
        })
      }
      const fm = parseFrontmatter(text)
      if (!fm) {
        diagnostics.push({
          id: 'FW-AGENT-004',
          severity: 'error',
          rule: 'agent-skill-valid',
          file: rel,
          line: 1,
          message: `Skill "${rel}" is missing YAML frontmatter.`,
          suggestion: 'Add YAML frontmatter with `name` and `description`.',
        })
        continue
      }
      const name = scalar(fm.fields, 'name')
      if (name && (!/^[a-z0-9][a-z0-9-]*$/.test(name) || name.length > SKILL_NAME_MAX_CHARS)) {
        diagnostics.push({
          id: 'FW-AGENT-004',
          severity: 'error',
          rule: 'agent-skill-valid',
          file: rel,
          line: 2,
          message: `Skill "${rel}" has invalid \`name: ${name}\` (must be lowercase letters, digits, hyphens, <= ${SKILL_NAME_MAX_CHARS} chars).`,
          suggestion: 'Use a concise lowercase slug matching the folder name.',
        })
      }
      const desc = scalar(fm.fields, 'description')
      if (!desc) {
        diagnostics.push({
          id: 'FW-AGENT-004',
          severity: 'error',
          rule: 'agent-skill-valid',
          file: rel,
          line: 2,
          message: `Skill "${rel}" is missing a required \`description\` field.`,
          suggestion: 'Add a concise third-person `description` (with negative triggers for look-alike tasks).',
        })
      } else if (desc.length > SKILL_DESCRIPTION_MAX_CHARS) {
        diagnostics.push({
          id: 'FW-AGENT-004',
          severity: 'error',
          rule: 'agent-skill-valid',
          file: rel,
          line: 2,
          message: `Skill "${rel}" \`description\` is ${desc.length} chars (exceeds recommended ${SKILL_DESCRIPTION_MAX_CHARS}-char budget).`,
          suggestion: 'Trim the description so it stays concise in the shared 20,000-token customization budget.',
        })
      }
    }
  }

  // 4. Custom Subagents (.agents/agents/*.md or .agents/agents/<name>/agent.md) — FW-AGENT-005
  const subagentsDir = join(agentsRoot, 'agents')
  if (existsSync(subagentsDir) && statSync(subagentsDir).isDirectory()) {
    const agentFiles: string[] = []
    for (const entry of readdirSync(subagentsDir).sort()) {
      const full = join(subagentsDir, entry)
      if (statSync(full).isDirectory()) {
        const nested = join(full, 'agent.md')
        if (existsSync(nested)) agentFiles.push(nested)
      } else if (entry.endsWith('.md')) {
        agentFiles.push(full)
      }
    }
    for (const file of agentFiles) {
      checkedFiles++
      const rel = relative(root, file).split('\\').join('/')
      const text = readFileSync(file, 'utf8')
      const fm = parseFrontmatter(text)
      if (!fm) {
        diagnostics.push({
          id: 'FW-AGENT-005',
          severity: 'error',
          rule: 'agent-subagent-valid',
          file: rel,
          line: 1,
          message: `Custom subagent "${rel}" is missing YAML frontmatter.`,
          suggestion: 'Add YAML frontmatter declaring `name`, `description`, and `tools`.',
        })
        continue
      }
      if (!scalar(fm.fields, 'name') || !scalar(fm.fields, 'description')) {
        diagnostics.push({
          id: 'FW-AGENT-005',
          severity: 'error',
          rule: 'agent-subagent-valid',
          file: rel,
          line: 2,
          message: `Custom subagent "${rel}" must declare both \`name\` and \`description\`.`,
          suggestion: 'Add `name` and `description` to the YAML frontmatter.',
        })
      }
      const model = scalar(fm.fields, 'model')
      if (model && !AGENT_MODELS.has(model)) {
        diagnostics.push({
          id: 'FW-AGENT-005',
          severity: 'error',
          rule: 'agent-subagent-valid',
          file: rel,
          line: 2,
          message: `Custom subagent "${rel}" specifies unknown model tier "${model}".`,
          suggestion: `Use one of: ${[...AGENT_MODELS].join(', ')}.`,
        })
      }
      const execPolicy = scalar(fm.fields, 'commandExecutionPolicy')
      if (execPolicy && !AGENT_EXEC_POLICIES.has(execPolicy)) {
        diagnostics.push({
          id: 'FW-AGENT-005',
          severity: 'error',
          rule: 'agent-subagent-valid',
          file: rel,
          line: 2,
          message: `Custom subagent "${rel}" specifies unknown commandExecutionPolicy "${execPolicy}".`,
          suggestion: `Use one of: ${[...AGENT_EXEC_POLICIES].join(', ')}.`,
        })
      }
      for (const toolName of list(fm.fields, 'tools')) {
        if (!AGENT_KNOWN_TOOLS.has(toolName)) {
          diagnostics.push({
            id: 'FW-AGENT-005',
            severity: 'error',
            rule: 'agent-subagent-valid',
            file: rel,
            message: `Custom subagent "${rel}" lists unknown tool "${toolName}" (unmapped tool names can hang subagent execution).`,
            suggestion: `Use exact tool names such as: read_file, edit_file, write_file, run_command, send_message.`,
          })
        }
      }
    }
  }

  // 5. Lifecycle Hooks (.agents/hooks.json) — FW-AGENT-006
  const hooksFile = join(agentsRoot, 'hooks.json')
  if (existsSync(hooksFile)) {
    checkedFiles++
    const rel = '.agents/hooks.json'
    let parsed: unknown
    try {
      parsed = JSON.parse(readFileSync(hooksFile, 'utf8'))
    } catch (cause) {
      diagnostics.push({
        id: 'FW-AGENT-006',
        severity: 'error',
        rule: 'agent-hooks-valid',
        file: rel,
        message: `Invalid JSON in .agents/hooks.json: ${cause instanceof Error ? cause.message : String(cause)}`,
        suggestion: 'Fix the JSON syntax or regenerate with `bun fellow agent:setup`.',
      })
      parsed = null
    }
    if (parsed !== null) {
      if (typeof parsed !== 'object' || Array.isArray(parsed)) {
        diagnostics.push({
          id: 'FW-AGENT-006',
          severity: 'error',
          rule: 'agent-hooks-valid',
          file: rel,
          message: '.agents/hooks.json must be a top-level JSON object mapping hook names to event configs.',
          suggestion: 'Wrap hook definitions in `{ "my-hook": { ... } }`.',
        })
      } else {
        for (const [hookName, def] of Object.entries(parsed as Record<string, unknown>)) {
          if (!def || typeof def !== 'object' || Array.isArray(def)) {
            diagnostics.push({
              id: 'FW-AGENT-006',
              severity: 'error',
              rule: 'agent-hooks-valid',
              file: rel,
              message: `Hook "${hookName}" must be an object.`,
              suggestion: 'Define lifecycle event arrays (`PreToolUse`, `PostToolUse`, `Stop`, etc.) inside the hook object.',
            })
            continue
          }
          for (const [event, value] of Object.entries(def as Record<string, unknown>)) {
            if (event === 'enabled') {
              if (typeof value !== 'boolean') {
                diagnostics.push({
                  id: 'FW-AGENT-006',
                  severity: 'error',
                  rule: 'agent-hooks-valid',
                  file: rel,
                  message: `Hook "${hookName}.enabled" must be a boolean.`,
                  suggestion: 'Set `"enabled": true` or `"enabled": false`.',
                })
              }
              continue
            }
            if (HOOK_TOOL_EVENTS.has(event)) {
              if (!Array.isArray(value)) {
                diagnostics.push({
                  id: 'FW-AGENT-006',
                  severity: 'error',
                  rule: 'agent-hooks-valid',
                  file: rel,
                  message: `Hook "${hookName}.${event}" must be an array of matcher entries.`,
                  suggestion: 'Use `[{ "matcher": "run_command", "hooks": [{ "type": "command", "command": "..." }] }]`.',
                })
                continue
              }
              value.forEach((entry, idx) => {
                if (!entry || typeof entry !== 'object' || Array.isArray(entry) || !Array.isArray((entry as Record<string, unknown>).hooks)) {
                  diagnostics.push({
                    id: 'FW-AGENT-006',
                    severity: 'error',
                    rule: 'agent-hooks-valid',
                    file: rel,
                    message: `Hook "${hookName}.${event}[${idx}]" must be an object containing a "hooks" array.`,
                    suggestion: 'Use `{ "matcher": "run_command", "hooks": [{ "type": "command", "command": "..." }] }`.',
                  })
                  return
                }
                const handlers = (entry as { hooks: unknown[] }).hooks
                handlers.forEach((h, hIdx) => validateHookHandler(h, rel, `Hook "${hookName}.${event}[${idx}].hooks[${hIdx}]"`, diagnostics))
              })
            } else if (HOOK_SIMPLE_EVENTS.has(event)) {
              if (!Array.isArray(value)) {
                diagnostics.push({
                  id: 'FW-AGENT-006',
                  severity: 'error',
                  rule: 'agent-hooks-valid',
                  file: rel,
                  message: `Hook "${hookName}.${event}" must be an array of command handlers.`,
                  suggestion: `For ${event}, list handlers directly: \`[{ "type": "command", "command": "..." }]\` (no matcher wrapper).`,
                })
                continue
              }
              value.forEach((entry, idx) => {
                if (entry && typeof entry === 'object' && 'hooks' in entry && !('command' in entry)) {
                  diagnostics.push({
                    id: 'FW-AGENT-006',
                    severity: 'error',
                    rule: 'agent-hooks-valid',
                    file: rel,
                    message: `Hook "${hookName}.${event}[${idx}]" uses a nested "hooks" wrapper, which is only valid for PreToolUse/PostToolUse.`,
                    suggestion: `List handler objects directly under "${event}": \`[{ "type": "command", "command": "..." }]\`.`,
                  })
                  return
                }
                validateHookHandler(entry, rel, `Hook "${hookName}.${event}[${idx}]"`, diagnostics)
              })
            } else {
              diagnostics.push({
                id: 'FW-AGENT-006',
                severity: 'error',
                rule: 'agent-hooks-valid',
                file: rel,
                message: `Hook "${hookName}" declares unknown lifecycle event "${event}".`,
                suggestion: 'Valid events: SessionStart, PreToolUse, PostToolUse, PreInvocation, PostInvocation, Stop.',
              })
            }
          }
        }
      }
    }
  }

  // 6. Claude Code native layer (.claude/{rules,skills,agents,settings.json}) when present
  if (existsSync(claudeRoot) && statSync(claudeRoot).isDirectory()) {
    const claudeRulesDir = join(claudeRoot, 'rules')
    if (existsSync(claudeRulesDir) && statSync(claudeRulesDir).isDirectory()) {
      for (const entry of readdirSync(claudeRulesDir).sort()) {
        if (!entry.endsWith('.md')) continue
        const full = join(claudeRulesDir, entry)
        if (!statSync(full).isFile()) continue
        checkedFiles++
        const rel = relative(root, full).split('\\').join('/')
        const bytes = Buffer.byteLength(readFileSync(full, 'utf8'), 'utf8')
        if (bytes > PRELOADED_BYTE_LIMIT) {
          diagnostics.push({
            id: 'FW-AGENT-002',
            severity: 'warning',
            rule: 'agent-context-budget',
            file: rel,
            message: `Claude rule "${rel}" is ${bytes} bytes, exceeding the 24,000-byte context budget.`,
            suggestion: 'Split the rule into smaller path-scoped files or move procedures into `.claude/skills/`.',
          })
        }
      }
    }

    const claudeSkillsDir = join(claudeRoot, 'skills')
    if (existsSync(claudeSkillsDir) && statSync(claudeSkillsDir).isDirectory()) {
      for (const dir of readdirSync(claudeSkillsDir).sort()) {
        const folder = join(claudeSkillsDir, dir)
        if (!statSync(folder).isDirectory()) continue
        const skillFile = join(folder, 'SKILL.md')
        const rel = relative(root, skillFile).split('\\').join('/')
        if (!existsSync(skillFile)) {
          diagnostics.push({
            id: 'FW-AGENT-004',
            severity: 'error',
            rule: 'agent-skill-valid',
            file: relative(root, folder).split('\\').join('/'),
            message: `Claude skill directory "${dir}" is missing a required SKILL.md file.`,
            suggestion: `Add \`${rel}\` with YAML frontmatter (\`name\` and \`description\`).`,
          })
          continue
        }
        checkedFiles++
        const text = readFileSync(skillFile, 'utf8')
        const fm = parseFrontmatter(text)
        if (!fm || !scalar(fm.fields, 'description')) {
          diagnostics.push({
            id: 'FW-AGENT-004',
            severity: 'error',
            rule: 'agent-skill-valid',
            file: rel,
            line: 1,
            message: `Claude skill "${rel}" is missing YAML frontmatter or a required \`description\`.`,
            suggestion: 'Add YAML frontmatter with `name` and a concise `description`.',
          })
        }
      }
    }

    const claudeAgentsDir = join(claudeRoot, 'agents')
    if (existsSync(claudeAgentsDir) && statSync(claudeAgentsDir).isDirectory()) {
      for (const entry of readdirSync(claudeAgentsDir).sort()) {
        if (!entry.endsWith('.md')) continue
        const full = join(claudeAgentsDir, entry)
        if (!statSync(full).isFile()) continue
        checkedFiles++
        const rel = relative(root, full).split('\\').join('/')
        const fm = parseFrontmatter(readFileSync(full, 'utf8'))
        if (!fm || !scalar(fm.fields, 'name') || !scalar(fm.fields, 'description')) {
          diagnostics.push({
            id: 'FW-AGENT-005',
            severity: 'error',
            rule: 'agent-subagent-valid',
            file: rel,
            line: 1,
            message: `Claude custom agent "${rel}" must declare YAML frontmatter with \`name\` and \`description\`.`,
            suggestion: 'Add `name`, `description`, and `tools` to the frontmatter.',
          })
          continue
        }
        for (const toolName of [...list(fm.fields, 'tools'), ...list(fm.fields, 'disallowedTools')]) {
          if (!CLAUDE_KNOWN_TOOLS.has(toolName)) {
            diagnostics.push({
              id: 'FW-AGENT-005',
              severity: 'error',
              rule: 'agent-subagent-valid',
              file: rel,
              message: `Claude custom agent "${rel}" lists unknown tool "${toolName}".`,
              suggestion: 'Use valid Claude Code tool names (e.g. Read, Grep, Glob, Bash, Edit, Write).',
            })
          }
        }
      }
    }

    const claudeSettings = join(claudeRoot, 'settings.json')
    if (existsSync(claudeSettings)) {
      checkedFiles++
      const rel = '.claude/settings.json'
      let parsed: unknown
      try {
        parsed = JSON.parse(readFileSync(claudeSettings, 'utf8'))
      } catch (cause) {
        diagnostics.push({
          id: 'FW-AGENT-006',
          severity: 'error',
          rule: 'agent-hooks-valid',
          file: rel,
          message: `Invalid JSON in .claude/settings.json: ${cause instanceof Error ? cause.message : String(cause)}`,
          suggestion: 'Fix the JSON syntax or regenerate with `bun fellow agent:setup --claude`.',
        })
        parsed = null
      }
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && 'hooks' in parsed) {
        const hooksObj = (parsed as { hooks: unknown }).hooks
        if (!hooksObj || typeof hooksObj !== 'object' || Array.isArray(hooksObj)) {
          diagnostics.push({
            id: 'FW-AGENT-006',
            severity: 'error',
            rule: 'agent-hooks-valid',
            file: rel,
            message: '.claude/settings.json `hooks` must be an object mapping Claude Code hook events to arrays.',
            suggestion: 'Use `{ "hooks": { "PreToolUse": [...], "Stop": [...] } }`.',
          })
        } else {
          for (const [event, entries] of Object.entries(hooksObj as Record<string, unknown>)) {
            if (!CLAUDE_HOOK_EVENTS.has(event)) {
              diagnostics.push({
                id: 'FW-AGENT-006',
                severity: 'error',
                rule: 'agent-hooks-valid',
                file: rel,
                message: `.claude/settings.json declares unknown Claude hook event "${event}".`,
                suggestion: `Valid Claude Code events: ${[...CLAUDE_HOOK_EVENTS].join(', ')}.`,
              })
              continue
            }
            if (!Array.isArray(entries)) {
              diagnostics.push({
                id: 'FW-AGENT-006',
                severity: 'error',
                rule: 'agent-hooks-valid',
                file: rel,
                message: `.claude/settings.json hooks.${event} must be an array.`,
                suggestion: 'Use `[{ "hooks": [{ "type": "command", "command": "bun fellow hook ..." }] }]`.',
              })
              continue
            }
            entries.forEach((entry, idx) => {
              if (!entry || typeof entry !== 'object' || Array.isArray(entry) || !Array.isArray((entry as Record<string, unknown>).hooks)) {
                diagnostics.push({
                  id: 'FW-AGENT-006',
                  severity: 'error',
                  rule: 'agent-hooks-valid',
                  file: rel,
                  message: `.claude/settings.json hooks.${event}[${idx}] must contain a "hooks" array.`,
                  suggestion: 'Wrap handlers in `{ "hooks": [{ "type": "command", "command": "..." }] }`.',
                })
                return
              }
              ;(entry as { hooks: unknown[] }).hooks.forEach((h, hIdx) => {
                const label = `.claude/settings.json hooks.${event}[${idx}].hooks[${hIdx}]`
                validateHookHandler(h, rel, label, diagnostics)
                const command = String((h as { command?: unknown } | null)?.command ?? '')
                if (RUNS_FELLOW_HOOK.test(command) && !command.includes('CLAUDE_PROJECT_DIR')) {
                  diagnostics.push({
                    id: 'FW-AGENT-007',
                    severity: 'warning',
                    rule: 'agent-hooks-run-anywhere',
                    file: rel,
                    message: `${label} runs only while the agent is in the root of the project: in another folder it fails, and nothing is guarded.`,
                    suggestion: `Run \`bun fellow upgrade\`, or start the command with \`${CLAUDE_ROOT.trim()}\`.`,
                  })
                }
              })
            })
          }
        }
      }
    }
  }

  return { checkedFiles, diagnostics }
}
