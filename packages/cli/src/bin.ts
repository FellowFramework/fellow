#!/usr/bin/env bun
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { BUN_MINIMUM, bunIsSupported, configureLogger, FELLOW_VERSION, FellowError } from '@fellowframework/core'
import { findProjectRoot, setForget } from '@fellowframework/core/project'
import { agentCommands } from './agent/commands'
import { ciCommands } from './ci'
import { projectCommands, readProject, typecheck } from './commands'
import { generatorCommands } from './generators'
import { appGeneratorCommands } from './generators-app'
import { nearestName } from './names'
import { withClientTypes } from './plan'
import { EXIT, UsageError, failedInApplication, listenFailure, paint, renderDiagnostics, type Command, type CommandResult } from './runtime'
import { scaffoldCommands } from './scaffold'
import { stackCommands } from './stack-commands'
import { tenancyCommands } from './tenancy-commands'
import { keyCommands } from './key-commands'
import { moduleCommands } from './module-commands'
import { opsCommands } from './ops-commands'
import { backupCommands } from './backup-commands'
import { deployCommands } from './deploy-commands'
import { useDevelopmentSecret } from './dev-secret'
import { opsGeneratorCommands } from './generators-ops'
import { searchGeneratorCommands } from './generators-search'
import { registryCommands } from './registry-commands'
import { upgradeCommands } from './upgrade-commands'

const commands: Command[] = [
  ...scaffoldCommands,
  ...stackCommands,
  ...projectCommands,
  ...agentCommands({ commands: () => commands, typecheck, read: readProject }),
  ...tenancyCommands,
  ...keyCommands,
  ...moduleCommands,
  ...opsCommands,
  ...backupCommands,
  ...deployCommands,
  ...registryCommands,
  ...upgradeCommands,
  ...[...generatorCommands, ...searchGeneratorCommands, ...appGeneratorCommands, ...opsGeneratorCommands].map(withClientTypes),
  ...ciCommands,
]
setForget((file) => {
  delete require.cache[file]
})
/** What was probably meant, or what the family of the command has. */
function unknownCommand(name: string): string {
  const near = nearestName(name, commands.map((command) => command.name))
  const family = `${name.split(':')[0]}:`
  const relatives = commands.filter((command) => command.name.startsWith(family)).map((command) => command.name.slice(family.length))
  return `Unknown command "${name}". ${near ? `Did you mean \`fellow ${near}\`? ` : relatives.length > 0 ? `\`${family}\` has: ${relatives.sort().join(', ')}. ` : ''}Run \`fellow help\`.`
}
const GLOBAL_OPTIONS = [
  { name: 'json', type: 'boolean' as const, description: 'Print a single compact JSON object: { ok, command, exitCode, data, diagnostics }.' },
  { name: 'pretty', type: 'boolean' as const, description: 'Pretty-print --json output with indentation (for human inspection).' },
  { name: 'cwd', type: 'string' as const, description: 'Project directory. Default: nearest directory containing modules/.' },
]
// Commands whose remaining arguments are passed through to another tool.
const PASSTHROUGH = new Set(['dev', 'build'])

/**
 * Appends every command run to `.fellow/logs/cli.jsonl` in the project: the raw material for agent
 * benchmarks (tool calls, correction cycles). Never logs option values that may hold secrets.
 */
function logInvocation(root: string | null, name: string, argv: string[], exitCode: number, ms: number): void {
  if (process.env.FELLOW_NO_LOG || ['help', 'version', 'mcp', 'hook'].includes(name)) return
  try {
    const project = root ?? findProjectRoot()
    if (!existsSync(join(project, 'modules'))) return
    mkdirSync(join(project, '.fellow', 'logs'), { recursive: true })
    const flags = argv.filter((arg) => arg.startsWith('--')).map((arg) => arg.split('=')[0])
    appendFileSync(join(project, '.fellow', 'logs', 'cli.jsonl'), `${JSON.stringify({ at: new Date().toISOString(), command: name, flags, exitCode, ms: Math.round(ms), invoker: process.env.FELLOW_INVOKER ?? 'cli' })}\n`)
  } catch {
    // Logging must never change the outcome of a command.
  }
}

/**
 * Bun loads `.env` from the process directory only. With `--cwd` (or when run from a subdirectory) the
 * project's `.env` is loaded too, without overriding variables that are already set, as Bun does.
 */
function loadProjectEnv(root: string): void {
  const file = join(root, '.env')
  if (resolve(root) === resolve(process.cwd()) || !existsSync(file)) return
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    const match = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line)
    if (!match || match[1]! in process.env) continue
    let value = match[2]!
    if (/^(['"]).*\1$/.test(value)) value = value.slice(1, -1)
    else value = value.replace(/\s+#.*$/, '')
    process.env[match[1]!] = value
  }
}

function help(): CommandResult {
  return {
    data: {
      version: FELLOW_VERSION,
      globalOptions: GLOBAL_OPTIONS,
      exitCodes: { 0: 'ok', 1: 'problems found', 2: 'invalid usage', 3: 'environment not ready', 70: 'internal error' },
      commands: commands.map(({ run, ...command }) => ({ ...command, options: command.options ?? [], mutates: !!command.mutates })),
    },
    text: [
      `${paint.bold('Fellow Framework')} ${FELLOW_VERSION}`,
      '',
      'Usage: fellow <command> [arguments] [--json] [--cwd <dir>]',
      '',
      ...commands.map((command) => `  ${command.name.padEnd(17)} ${command.summary}`),
      '',
      'Run `fellow help <command>` for arguments and options. Every command supports --json.',
    ].join('\n'),
  }
}

function commandHelp(command: Command): CommandResult {
  const { run, ...data } = command
  return {
    data,
    text: [command.summary, '', `Usage: ${command.usage}`, ...(command.options?.length ? ['', 'Options:', ...command.options.map((option) => `  --${option.name.padEnd(18)} ${option.description}`)] : [])].join('\n'),
  }
}

async function main(raw: string[]): Promise<number> {
  // Global options are accepted anywhere before `--`, including before the command name. After `--`
  // everything is a positional argument, so free text such as a search query can never become an option.
  const end = raw.indexOf('--')
  const head = end === -1 ? raw : raw.slice(0, end)
  const tail = end === -1 ? [] : raw.slice(end)
  const json = head.includes('--json')
  const pretty = head.includes('--pretty')
  let cwd: string | undefined
  const options: string[] = []
  for (let index = 0; index < head.length; index++) {
    const arg = head[index]!
    if (arg === '--json' || arg === '--pretty') continue
    if (arg === '--cwd') cwd = head[++index]
    else if (arg.startsWith('--cwd=')) cwd = arg.slice(6)
    else options.push(arg)
  }
  const argv = [...options, ...tail]
  const name = options.find((arg) => !arg.startsWith('-')) ?? 'help'
  // stdout carries one JSON object (--json) or the MCP protocol: application logs (jobs run by `work --once`,
  // listeners) go to stderr there, still as JSON lines.
  if (json || name === 'mcp') configureLogger({ write: (entry) => console.error(JSON.stringify(entry)) })
  const started = performance.now()
  // One answer for every command on an old Bun, instead of whatever fails first. `doctor` and `help` still run.
  if (!bunIsSupported(Bun.version) && name !== 'doctor' && name !== 'help' && name !== 'version' && !head.includes('--version')) {
    const diagnostic = { id: 'FW-ENV-009', severity: 'error' as const, rule: 'cli', message: `Bun ${Bun.version} is too old: Fellow needs Bun ${BUN_MINIMUM} or newer.`, suggestion: 'Run `bun upgrade`.' }
    if (json) console.log(JSON.stringify({ ok: false, command: name, exitCode: EXIT.ENVIRONMENT, data: null, diagnostics: [diagnostic] }))
    else console.error(`error   ${diagnostic.id}\n        ${diagnostic.message}\n        fix: ${diagnostic.suggestion}`)
    return EXIT.ENVIRONMENT
  }
  const finish = (result: CommandResult): number => {
    const exitCode = result.exitCode ?? EXIT.OK
    logInvocation(cwd ? resolve(cwd) : null, name, options, exitCode, performance.now() - started)
    if (json) {
      const indent = pretty && process.env.FELLOW_INVOKER !== 'mcp' ? 2 : undefined
      console.log(JSON.stringify({ ok: exitCode === EXIT.OK, command: name, exitCode, data: result.data ?? null, diagnostics: result.diagnostics ?? [] }, null, indent))
    } else {
      if (result.text) console.log(result.text)
      const extra = result.text?.includes('error(s)') ? '' : renderDiagnostics(result.diagnostics ?? [])
      if (extra) console.error(`\n${extra}`)
    }
    return exitCode
  }
  const fail = (exitCode: number, id: string, message: string, suggestion?: string, data?: unknown): number =>
    finish({ exitCode, data, diagnostics: [{ id, severity: 'error', rule: 'cli', message, suggestion }] })

  const root = cwd ? resolve(cwd) : findProjectRoot()
  try {
    if (name === 'version' || options.includes('--version')) return finish({ data: { version: FELLOW_VERSION }, text: FELLOW_VERSION })
    const rest = argv.slice(argv.indexOf(name) + 1)
    if (name === 'help' || argv.length === 0) {
      const target = rest.find((arg) => !arg.startsWith('-'))
      const command = commands.find((entry) => entry.name === target)
      if (target && !command) throw new UsageError(unknownCommand(target))
      return finish(command ? commandHelp(command) : help())
    }
    const command = commands.find((entry) => entry.name === name)
    if (!command) throw new UsageError(unknownCommand(name))
    if (options.includes('--help') || options.includes('-h')) return finish(commandHelp(command))

    const specs = command.options ?? []
    const parsed = parseArgs({
      args: rest,
      options: Object.fromEntries(specs.map((option) => [option.name, { type: option.type, ...(option.multiple ? { multiple: true } : {}) }])),
      allowPositionals: true,
      strict: !PASSTHROUGH.has(command.name),
    })
    const flags = Object.fromEntries(
      Object.entries(parsed.values).map(([key, value]) => [key, Array.isArray(value) ? value.join(',') : value]),
    ) as Record<string, string | boolean | undefined>
    const lists = Object.fromEntries(Object.entries(parsed.values).filter((entry): entry is [string, string[]] => Array.isArray(entry[1])))
    if (!existsSync(root)) throw new UsageError(`There is no folder ${root}.`)
    loadProjectEnv(root)
    useDevelopmentSecret(root, { create: command.name === 'dev' })
    const args = PASSTHROUGH.has(command.name) ? rest : parsed.positionals
    return finish(await command.run({ root, args, flags, lists, json }))
  } catch (cause) {
    if (cause instanceof UsageError || (cause as { code?: string })?.code?.startsWith('ERR_PARSE_ARGS')) {
      return fail(EXIT.USAGE, 'FW-CLI-001', (cause as Error).message, 'Run `fellow help <command>`.')
    }
    if (cause instanceof FellowError) {
      const environment = cause.code.startsWith('config.')
      return fail(environment ? EXIT.ENVIRONMENT : EXIT.FAILED, `FW-ERR-${cause.code}`, cause.message, environment ? 'Run `fellow doctor`.' : undefined, cause.details)
    }
    const error = cause as { code?: string; message?: string; stack?: string }
    if (typeof error?.code === 'string' && /^(ERR_POSTGRES|ECONNREFUSED|ENOTFOUND)/.test(error.code)) {
      return fail(EXIT.ENVIRONMENT, 'FW-ENV-002', `Database error: ${error.message}`, 'Run `fellow doctor`.')
    }
    const listen = listenFailure(cause)
    if (listen) return finish(listen)
    const place = failedInApplication(cause, root)
    if (place) {
      const { issues } = error as { issues?: { path: PropertyKey[]; message: string }[] }
      const message = `The code of the application failed: ${issues?.map(({ path, message }) => `${path.map(String).join('.')}: ${message}`).join('; ') || error?.message || String(cause)}`
      return finish({ exitCode: EXIT.FAILED, data: { stack: error?.stack }, diagnostics: [{ id: 'FW-CLI-071', severity: 'error', rule: 'application-code', ...place, message, suggestion: 'Fix it and run the command again. `fellow check` lists everything that does not load.' }] })
    }
    return fail(EXIT.INTERNAL, 'FW-CLI-070', `Internal error: ${error?.stack ?? String(cause)}`, 'This is a bug in Fellow. Please report it.')
  }
}

process.exit(await main(process.argv.slice(2)))
