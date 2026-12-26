import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline/promises'
import {
  ASSISTANT_FILES,
  STACK_ASSISTANTS,
  parseStackAnswers,
  planStack,
  type StackAnswers,
  type StackAssistant,
  type StackBlueprint,
  type StackPlanResult,
  type StackQuestion,
} from '@fellowframework/core/stack'
import {
  STACK_BLUEPRINT_FILE,
  detectStackFromRoot,
  loadProject,
} from '@fellowframework/core/project'
import { EXIT, UsageError, paint, renderDiagnostics, type Command, type CommandContext } from './runtime'

function parseBooleanFlag(value: string | boolean | undefined, name: string): boolean | undefined {
  if (value === undefined) return undefined
  if (typeof value === 'boolean') return value
  const normalized = value.trim().toLowerCase()
  if (normalized === 'true' || normalized === '1' || normalized === 'yes') return true
  if (normalized === 'false' || normalized === '0' || normalized === 'no') return false
  throw new UsageError(`--${name} must be "true" or "false", got "${value}".`)
}

function parseListFlag(value: string | boolean | undefined): string[] | undefined {
  if (value === undefined || typeof value === 'boolean') return undefined
  const trimmed = value.trim()
  if (!trimmed || trimmed.toLowerCase() === 'none') return []
  return trimmed.split(',').map((item) => item.trim()).filter(Boolean)
}

/** Parses `--assistants claude,codex,qwen,gemini | all | none`. */
export function parseAssistantsFlag(value: string | boolean | undefined): StackAssistant[] | undefined {
  if (value === undefined || typeof value === 'boolean') return undefined
  const trimmed = value.trim().toLowerCase()
  if (!trimmed || trimmed === 'none') return []
  if (trimmed === 'all') return [...STACK_ASSISTANTS]
  const raw = trimmed.split(',').map((item) => item.trim()).filter(Boolean)
  const out: StackAssistant[] = []
  for (const item of raw) {
    if ((STACK_ASSISTANTS as readonly string[]).includes(item)) {
      if (!out.includes(item as StackAssistant)) out.push(item as StackAssistant)
    } else {
      throw new UsageError(`Unknown assistant "${item}". Expected: ${STACK_ASSISTANTS.join(', ')}, all, or none.`)
    }
  }
  return out
}

/** Detects active coding assistant(s) from well-known CLI environment variables (returns undefined if none detected). */
export function detectActiveAssistants(env: Record<string, string | undefined> = process.env): StackAssistant[] | undefined {
  const found: StackAssistant[] = []
  if (env.CLAUDECODE || env.CLAUDE_CODE || env.CLAUDE_CODE_ENTRYPOINT) found.push('claude')
  if (env.CODEX_CLI || env.CODEX_SANDBOX || env.OPENAI_CODEX) found.push('codex')
  if (env.QWEN_CODE || env.QWEN_CLI) found.push('qwen')
  if (env.GEMINI_CLI || env.ANTIGRAVITY_AGENT || env.ANTIGRAVITY_CLI || env.ANTIGRAVITY) found.push('gemini')
  return found.length > 0 ? found : undefined
}

/** Loads answers JSON either from an inline JSON object string or from a file path. */
/** The answers in a file or in the command line, and the keys that are not answers. */
export function loadStackInput(raw: string, baseDir: string): { answers: Partial<StackAnswers>; unknown?: string[] } {
  const trimmed = raw.trim()
  let text: string
  if (trimmed.startsWith('{')) {
    text = trimmed
  } else {
    const candidate = resolve(baseDir, trimmed)
    if (!existsSync(candidate)) throw new UsageError(`Stack file not found: ${trimmed}`)
    text = readFileSync(candidate, 'utf8')
  }
  let json: unknown
  try {
    json = JSON.parse(text)
  } catch (cause) {
    throw new UsageError(`Invalid JSON in stack input: ${cause instanceof Error ? cause.message : String(cause)}`)
  }
  const parsed = parseStackAnswers(json)
  if (!parsed.ok) throw new UsageError(parsed.issues.join(' '))
  return { answers: parsed.value, unknown: parsed.unknown }
}

function answersFromFlags(context: CommandContext): { answers: Partial<StackAnswers>; unknown?: string[] } {
  const base = context.flags.answers ? loadStackInput(String(context.flags.answers), process.cwd()) : { answers: {} }
  const overrides: Record<string, unknown> = { ...base.answers }
  const set = (key: keyof StackAnswers, val: unknown) => {
    if (val !== undefined) overrides[key] = val
  }
  set('projectName', context.flags.name)
  set('kind', context.flags.kind)
  set('frontend', context.flags.frontend)
  set('database', context.flags.database)
  set('pgvector', parseBooleanFlag(context.flags.pgvector, 'pgvector'))
  set('tenancy', context.flags.tenancy)
  set('auth', context.flags.auth)
  set('cache', context.flags.cache)
  set('storage', context.flags.storage)
  set('notifications', parseListFlag(context.flags.notifications))
  set('operations', parseListFlag(context.flags.operations))
  set('knowledge', context.flags.knowledge)
  set('ask', parseBooleanFlag(context.flags.ask, 'ask'))
  set('telemetry', context.flags.telemetry)
  set('deploy', context.flags.deploy)
  set('scale', context.flags.scale)
  set('docker', parseBooleanFlag(context.flags.docker, 'docker'))
  set('assistants', parseAssistantsFlag(context.flags.assistants))

  const parsed = parseStackAnswers(overrides)
  if (!parsed.ok) throw new UsageError(parsed.issues.join(' '))
  return { answers: parsed.value, unknown: base.unknown }
}

async function detectCurrentBlueprint(root: string): Promise<StackBlueprint | undefined> {
  const hasModules = existsSync(join(root, 'modules'))
  const hasAstro = existsSync(join(root, 'astro.config.ts')) || existsSync(join(root, 'astro.config.mjs'))
  const hasBlueprint = existsSync(join(root, STACK_BLUEPRINT_FILE))
  if (!hasModules && !hasAstro && !hasBlueprint) return undefined
  const project = hasModules ? await loadProject(root) : undefined
  return detectStackFromRoot(root, project).blueprint
}

function parseInteractiveAnswer(question: StackQuestion, raw: string): unknown {
  const trimmed = raw.trim()
  if (!trimmed) return question.default
  if (question.multi) {
    if (trimmed.toLowerCase() === 'none' || trimmed === '0') return []
    const tokens = trimmed.split(',').map((t) => t.trim()).filter(Boolean)
    const values: string[] = []
    for (const token of tokens) {
      const idx = Number(token)
      const opt = Number.isInteger(idx) && idx >= 1 && idx <= question.options.length
        ? question.options[idx - 1]
        : question.options.find((o) => String(o.value) === token)
      if (opt && !values.includes(String(opt.value))) values.push(String(opt.value))
    }
    return values
  }
  const idx = Number(trimmed)
  if (Number.isInteger(idx) && idx >= 1 && idx <= question.options.length) {
    return question.options[idx - 1]!.value
  }
  const match = question.options.find((o) => String(o.value) === trimmed.toLowerCase())
  if (match) return match.value
  return undefined
}

async function runInteractiveInterview(initial: Partial<StackAnswers>, current?: StackBlueprint): Promise<StackPlanResult> {
  const answers: Partial<StackAnswers> = { ...initial }
  let result = planStack({ answers, current })
  const rl = createInterface({ input: process.stdin, output: process.stdout })
  try {
    console.log(paint.bold('\nFellow Stack Advisor'))
    console.log(paint.dim('Answer a few plain-language questions to assemble the right Fellow stack. Press Enter to accept a default.\n'))
    while (result.status === 'needs-input' && result.nextQuestions.length > 0) {
      for (const question of result.nextQuestions) {
        console.log(`${paint.bold(question.plainQuestion)}`)
        console.log(paint.dim(`  ${question.whyItMatters}`))
        question.options.forEach((opt, index) => {
          const isDefault = Array.isArray(question.default)
            ? (question.default as unknown[]).includes(opt.value)
            : question.default === opt.value
          console.log(`  ${paint.cyan(String(index + 1))}) ${opt.label}${isDefault ? paint.green(' (default)') : ''} — ${opt.summary}`)
          if (opt.note) console.log(`     ${paint.yellow(`note: ${opt.note}`)}`)
        })
        const prompt = question.multi ? 'Choose comma-separated numbers (or "none"): ' : 'Choose a number or value [Enter for default]: '
        for (;;) {
          const input = await rl.question(prompt)
          const parsed = parseInteractiveAnswer(question, input)
          if (parsed !== undefined) {
            ;(answers as Record<string, unknown>)[question.id] = parsed
            console.log('')
            break
          }
          console.log(paint.yellow('  Unrecognized choice; enter an option number or value.'))
        }
      }
      result = planStack({ answers, current })
    }
  } finally {
    rl.close()
  }
  return result
}

function renderStackText(result: StackPlanResult, writtenPath?: string): string {
  if (result.status === 'invalid') return renderDiagnostics(result.diagnostics)
  const lines: string[] = []
  if (result.status === 'needs-input') {
    lines.push(paint.bold('Fellow Stack Advisor — next questions'))
    for (const q of result.nextQuestions) {
      lines.push(`\n${paint.cyan(q.id)}: ${q.plainQuestion}`)
      lines.push(`  ${paint.dim(q.whyItMatters)}`)
      for (const opt of q.options) {
        lines.push(`  - ${paint.bold(String(opt.value))}: ${opt.label} — ${opt.summary}`)
      }
    }
    lines.push(`\n${paint.dim('Pass --answers \'{...}\', flags like --kind saas, --defaults to accept defaults, or run interactively in a TTY.')}`)
  } else if (result.blueprint) {
    const bp = result.blueprint
    lines.push(`${paint.bold('Fellow Stack Blueprint')}  ${paint.cyan(bp.name)}  (${paint.green(`template: ${bp.template}`)})`)
    lines.push(`  kind: ${bp.answers.kind} · frontend: ${bp.answers.frontend} · database: ${bp.answers.database} · tenancy: ${bp.answers.tenancy} · auth: ${bp.answers.auth}`)
    lines.push(`  cache: ${bp.answers.cache} · storage: ${bp.answers.storage} · deploy: ${bp.deploy.target} (${bp.answers.scale}) · ask: ${bp.answers.ask ? 'yes' : 'no'}`)
    if (bp.answers.assistants.length > 0) {
      lines.push(`  instructions: ${bp.answers.assistants.map((a) => `${a} (${ASSISTANT_FILES[a]})`).join(', ')}`)
    }
    lines.push('', paint.bold('Packages'))
    for (const pkg of bp.packages) lines.push(`  - ${pkg.name}${pkg.dev ? ' (dev)' : ''} — ${pkg.reason}`)
    if (bp.env.length > 0) {
      lines.push('', paint.bold('Environment variables'))
      for (const env of bp.env) lines.push(`  - ${env.name}${env.required ? ' (required)' : ''}: ${env.description}`)
    }
    if (bp.limits.length > 0) {
      lines.push('', paint.yellow('Honest limits'))
      for (const limit of bp.limits) lines.push(`  - ${limit}`)
    }
    if (result.diff) {
      lines.push('', paint.bold('Evolution plan'))
      for (const change of result.diff.appChanges) lines.push(`  - ${change}`)
      for (const cmd of result.diff.commands) lines.push(`  $ ${cmd}`)
    } else {
      lines.push('', paint.bold('Next commands'))
      lines.push(`  $ ${bp.commands.create}`)
      for (const cmd of [...bp.commands.setup, ...bp.commands.verify]) lines.push(`  $ ${cmd}`)
    }
    if (writtenPath) lines.push('', paint.green(`Wrote blueprint to ${writtenPath}`))
  }
  return lines.join('\n')
}

export const stackCommands: Command[] = [
  {
    name: 'stack',
    summary: 'Plan a new Fellow stack or evolve the current project interactively or via --json.',
    usage: 'fellow stack [--answers <json-or-file>] [--kind ...] [--frontend ...] [--database ...] [--defaults] [--write <file>]',
    options: [
      { name: 'answers', type: 'string', description: 'JSON object or path to a JSON file with partial answers or an existing blueprint.' },
      { name: 'name', type: 'string', description: 'Project name (lowercase letters, digits, hyphens).' },
      { name: 'kind', type: 'string', description: 'Project kind: site, web-app, saas, api, module.' },
      { name: 'frontend', type: 'string', description: 'Front end: vue, astro, react, none.' },
      { name: 'database', type: 'string', description: 'Database: postgres, none.' },
      { name: 'pgvector', type: 'string', description: 'Include pgvector in local PostgreSQL image and init script: true (default) or false.' },
      { name: 'tenancy', type: 'string', description: 'Tenancy: none, multi.' },
      { name: 'auth', type: 'string', description: 'Authentication: none, sessions, bearer, oidc.' },
      { name: 'cache', type: 'string', description: 'Cache backend: none, memory, postgres, redis (any server with its protocol: Redis, Valkey, KiviDB).' },
      { name: 'storage', type: 'string', description: 'File storage: none, local, s3.' },
      { name: 'notifications', type: 'string', description: 'Comma-separated channels: database,smtp,webhook (or none).' },
      { name: 'operations', type: 'string', description: 'Comma-separated background ops: jobs,workflows,schedules,realtime (or none).' },
      { name: 'knowledge', type: 'string', description: 'Built-in knowledge endpoint: none, docs, docs+contracts.' },
      { name: 'ask', type: 'string', description: 'Include @fellowframework/ask (<fellow-ask>, WebMCP/MCP): true or false.' },
      { name: 'telemetry', type: 'string', description: 'Telemetry: none, otel.' },
      { name: 'deploy', type: 'string', description: 'Deploy target: aot-binary, bun-server, compiled-binary, static, cloudflare-static.' },
      { name: 'scale', type: 'string', description: 'Scale profile: single-instance, multi-instance.' },
      { name: 'docker', type: 'string', description: 'Generate local docker-compose.yml when services need it: true or false.' },
      { name: 'assistants', type: 'string', description: 'AI coding assistants to generate instruction files for: claude,codex,qwen,gemini, all, or none.' },
      { name: 'defaults', type: 'boolean', description: 'Fill unanswered questions with sensible defaults and return a ready blueprint.' },
      { name: 'write', type: 'string', description: 'Write the resulting blueprint JSON to this file (e.g. stack.json or .fellow/stack.json).' },
      { name: 'fresh', type: 'boolean', description: 'Plan a new project even when run inside an existing Fellow directory.' },
    ],
    async run(context) {
      const { answers, unknown } = answersFromFlags(context)
      const current = context.flags.fresh ? undefined : await detectCurrentBlueprint(context.root)
      let result = planStack({ answers, unknown, current, useDefaults: Boolean(context.flags.defaults) })

      if (!context.json && process.stdin.isTTY && process.stdout.isTTY && result.status === 'needs-input' && !context.flags.defaults) {
        result = await runInteractiveInterview(answers, current)
      }

      let writtenPath: string | undefined
      if (context.flags.write) {
        if (result.status === 'invalid' || !result.blueprint) {
          return {
            exitCode: EXIT.FAILED,
            data: result,
            diagnostics: result.diagnostics,
            text: renderStackText(result),
          }
        }
        const target = resolve(process.cwd(), String(context.flags.write))
        mkdirSync(dirname(target), { recursive: true })
        writeFileSync(target, `${JSON.stringify(result.blueprint, null, 2)}\n`)
        writtenPath = String(context.flags.write)
      }

      return {
        exitCode: result.status === 'invalid' ? EXIT.FAILED : EXIT.OK,
        data: writtenPath ? { ...result, written: writtenPath } : result,
        diagnostics: result.diagnostics,
        text: renderStackText(result, writtenPath),
      }
    },
  },
]
