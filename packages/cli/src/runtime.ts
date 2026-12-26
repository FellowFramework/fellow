import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { basename, join, relative, resolve } from 'node:path'
import type { Diagnostic } from '@fellowframework/core'
import { lineOf, readPackageJson } from '@fellowframework/core/project'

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

/** True when a user explicitly confirms a `[y/N]` prompt (`y` or `yes`, case-insensitive). */
export function isAffirmative(answer: string): boolean {
  return /^(y|yes)$/i.test(answer.trim())
}

/**
 * Asks a single-line `[y/N]` confirmation question on an interactive terminal.
 * Empty input (Enter), `n`/`no`, anything other than `y`/`yes`, or EOF (Ctrl+D) returns `false`.
 */
export async function confirmInteractive(
  prompt: string,
  input: NodeJS.ReadableStream = process.stdin,
  output: Pick<NodeJS.WritableStream, 'write'> = process.stdout,
): Promise<boolean> {
  output.write(prompt)
  const answer = await new Promise<string>((resolve) => {
    let buffer = ''
    const finish = (value: string) => {
      input.removeListener('data', onData)
      input.removeListener('end', onEnd)
      input.removeListener('close', onEnd)
      input.pause()
      resolve(value)
    }
    const onData = (chunk: Buffer | string) => {
      buffer += String(chunk)
      const newline = buffer.search(/\r?\n/)
      if (newline !== -1) finish(buffer.slice(0, newline))
    }
    const onEnd = () => finish(buffer)
    input.on('data', onData)
    input.once('end', onEnd)
    input.once('close', onEnd)
    input.resume()
  })
  return isAffirmative(answer)
}

/** Whether a person can be asked. Not under `--json`, a pipe or the MCP server: nobody would read the question. */
export const personAtTerminal = (context: CommandContext): boolean => !context.json && process.env.FELLOW_INVOKER !== 'mcp' && !!process.stdin.isTTY && !!process.stdout.isTTY

export function parsePort(value: unknown, fallback: number, label = '--port'): number {
  if (value === undefined || value === null || value === '') return fallback
  const raw = String(value).trim()
  if (!/^\d+$/.test(raw)) throw new UsageError(`${label} must be an integer between 0 and 65535 (got "${raw}").`)
  const port = Number(raw)
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new UsageError(`${label} must be an integer between 0 and 65535 (got "${raw}").`)
  }
  return port
}

/**
 * Classifies OS socket bind/listen errors (EADDRINUSE, EACCES on listen, EADDRNOTAVAIL) as an environment
 * failure (exit 3, FW-ENV-007) instead of falling through to FW-CLI-070 ("bug in Fellow").
 */
export function listenFailure(
  cause: unknown,
  context: { command?: string; hostname?: string; port?: number } = {},
): CommandResult | null {
  const candidates = [cause, (cause as { cause?: unknown } | null)?.cause]
  const err = candidates.find(
    (entry): entry is { code?: string; syscall?: string; message?: string } =>
      Boolean(entry && typeof entry === 'object' && typeof (entry as { code?: unknown }).code === 'string'),
  )
  if (!err) return null
  const code = err.code!
  if (code !== 'EADDRINUSE' && code !== 'EADDRNOTAVAIL' && !(code === 'EACCES' && err.syscall === 'listen')) return null

  const command = context.command ?? 'fellow'
  const where =
    context.hostname !== undefined && context.port !== undefined
      ? `${context.hostname}:${context.port}`
      : context.port !== undefined
        ? `port ${context.port}`
        : null
  const data = { code, ...(context.hostname !== undefined && { hostname: context.hostname }), ...(context.port !== undefined && { port: context.port }) }

  if (code === 'EADDRINUSE') {
    const nextPort = context.port !== undefined && context.port > 0 && context.port < 65535 ? context.port + 1 : 3001
    const message = where ? `Cannot start ${command}: ${where} is already in use.` : `Network port is already in use: ${err.message ?? code}`
    const suggestion =
      context.port !== undefined && context.port > 0
        ? `Stop the process using port ${context.port} or run \`${command} --port ${nextPort}\`.`
        : `Stop the process using that port or choose another with \`--port <port>\`.`
    return { exitCode: EXIT.ENVIRONMENT, data, diagnostics: [{ id: 'FW-ENV-007', severity: 'error', rule: 'port-available', message, suggestion }] }
  }
  if (code === 'EACCES') {
    const message = where ? `Cannot start ${command}: permission denied binding ${where}.` : `Permission denied binding network port: ${err.message ?? code}`
    return {
      exitCode: EXIT.ENVIRONMENT,
      data,
      diagnostics: [{ id: 'FW-ENV-007', severity: 'error', rule: 'port-available', message, suggestion: `Use an unprivileged port (>= 1024), for example \`${command} --port 3000\`.` }],
    }
  }
  const message = where ? `Cannot start ${command}: address ${where} is not available on this machine.` : `Network address is not available: ${err.message ?? code}`
  return {
    exitCode: EXIT.ENVIRONMENT,
    data,
    diagnostics: [{ id: 'FW-ENV-007', severity: 'error', rule: 'port-available', message, suggestion: `Use a local interface such as \`${command} --host localhost\` or \`--host 127.0.0.1\`.` }],
  }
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

export const isAstroSite = (root: string) => ['astro.config.ts', 'astro.config.mjs', 'astro.config.js'].some((file) => existsSync(join(root, file)))

/** The same path for a folder and for a link to it: what the runtime and the linter say has the real one. */
export function insideOf(root: string, file: string): string | null {
  const base = [root, existsSync(root) ? realpathSync(root) : root].find((folder) => file.startsWith(`${folder}/`))
  return base ? file.slice(base.length + 1) : null
}

/** The code of Fellow: installed in an application, or in its own repository. */
const PACKAGES = `${resolve(import.meta.dir, '../..')}/`
const ofFellow = (file: string) => file.includes('/node_modules/@fellowframework/') || (file.startsWith(PACKAGES) && /^\w+\/src\//.test(file.slice(PACKAGES.length)))

/**
 * Where the application's own code failed, or `null` when it was Fellow or the environment. A library that the
 * application called counts as the application, and so does another package of its repository. Empty when nothing says
 * where: Fellow throws errors that know it.
 */
export function failedInApplication(cause: unknown, root: string): { file?: string; line?: number } | null {
  const error = ((cause as { errors?: unknown[] } | null)?.errors?.[0] ?? cause) as { stack?: string; referrer?: string; specifier?: string; issues?: unknown; position?: { file?: string; line?: number } | null } | undefined
  const place = (file: string, line?: number) => {
    if (ofFellow(file)) return null
    return file.includes('/node_modules/') ? {} : { file: insideOf(root, file) ?? relative(existsSync(root) ? realpathSync(root) : root, file), line }
  }
  if (error?.position?.file) return place(error.position.file, error.position.line)
  // An import that leads nowhere says who asked for it.
  if (error?.referrer) return place(error.referrer, existsSync(error.referrer) ? lineOf(readFileSync(error.referrer, 'utf8'), error.specifier ?? '') : undefined)
  for (const frame of (error?.stack ?? '').split('\n')) {
    const [, file, line] = /^\s*at (?:async )?(?:.*? \()?(?:file:\/\/)?(\/.*?):(\d+)(?::\d+)?\)?$/.exec(frame) ?? []
    if (file && !/\/node_modules\/(?!@fellowframework\/)/.test(file)) return place(file, Number(line))
  }
  // A name that is not exported has no stack: the message says the file that was looked in, and not who asked.
  const [, looked] = /\bmodule '([^']+)'(?:\.| does not have an export)/.exec(cause instanceof SyntaxError ? cause.message : '') ?? []
  if (looked) return place(looked) ?? {}
  return typeof cause !== 'object' || Array.isArray(error?.issues) ? {} : null
}

/** The name in package.json: what tells one system from another in a mailbox and on paper. */
export function applicationName(root: string): string {
  try {
    return readPackageJson(root).name || basename(root)
  } catch {
    return basename(root)
  }
}
