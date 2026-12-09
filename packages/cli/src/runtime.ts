import type { Diagnostic } from '@fellowframework/core'

/** Stable exit codes. Automation may rely on them. */
export const EXIT = {
  OK: 0,
  /** The command ran and found problems: diagnostics, failing tests, generator conflicts. */
  FAILED: 1,
  /** Invalid invocation: unknown command, missing or malformed arguments. */
  USAGE: 2,
  /** The environment is not ready: missing variables, unreachable database, missing tools. */
  ENVIRONMENT: 3,
  /** Bug in Fellow itself. */
  INTERNAL: 70,
} as const

export interface CommandResult {
  exitCode?: number
  data?: unknown
  diagnostics?: Diagnostic[]
  /** Human-readable rendering. Ignored with --json. */
  text?: string
}

export interface CommandContext {
  /** Project root (resolved from --cwd or the nearest directory containing `modules/`). */
  root: string
  args: string[]
  flags: Record<string, string | boolean | undefined>
  /** Every value of each repeatable (`multiple`) option, as given: `flags` joins them with commas. */
  lists?: Record<string, string[]>
  json: boolean
}

export interface OptionSpec {
  name: string
  type: 'boolean' | 'string'
  description: string
  /** A string option that may be repeated; the values are joined with commas (`--permission a --permission b` = `a,b`). */
  multiple?: boolean
}

export interface Command {
  name: string
  summary: string
  usage: string
  options?: OptionSpec[]
  /** True when the command changes files, the database or issues credentials. */
  mutates?: boolean
  run(context: CommandContext): Promise<CommandResult>
}

export class UsageError extends Error {}

export function requireArg(context: CommandContext, index: number, name: string): string {
  const value = context.args[index]
  if (!value) throw new UsageError(`Missing argument <${name}>.`)
  return value
}

const color = (code: number) => (text: string) => (process.stdout.isTTY ? `\x1b[${code}m${text}\x1b[0m` : text)
export const paint = { red: color(31), yellow: color(33), green: color(32), dim: color(2), bold: color(1), cyan: color(36) }

export function renderDiagnostics(diagnostics: Diagnostic[]): string {
  if (diagnostics.length === 0) return ''
  const lines = diagnostics.map((d) => {
    const label = d.severity === 'error' ? paint.red('error  ') : d.severity === 'warning' ? paint.yellow('warning') : paint.dim('info   ')
    const where = d.file ? `${d.file}${d.line ? `:${d.line}` : ''}` : ''
    return `${label} ${paint.bold(d.id)} ${paint.cyan(where)}\n        ${d.message}${d.suggestion ? `\n        ${paint.dim(`fix: ${d.suggestion}`)}` : ''}`
  })
  const errors = diagnostics.filter((d) => d.severity === 'error').length
  const warnings = diagnostics.filter((d) => d.severity === 'warning').length
  return `${lines.join('\n')}\n\n${errors} error(s), ${warnings} warning(s)`
}
