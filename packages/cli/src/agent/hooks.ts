// Deterministic lifecycle hook runtime for AI coding agents (`bun fellow hook <pre-tool|stop|session-start>`).
// Works natively with BOTH Antigravity (camelCase JSON) and Claude Code (snake_case JSON + hookSpecificOutput),
// auto-detecting the client format or accepting `--format antigravity|claude`. Zero external scripts.
import { existsSync } from 'node:fs'
import { basename, dirname, join, relative, resolve } from 'node:path'
import type { Diagnostic } from '@fellowframework/core'
import { loadProject, validateProject } from '@fellowframework/core/project'
import { declaredDeploy } from '../deploy-commands'
import { git } from '../git'
import type { Command } from '../runtime'
import { accessState, waiting } from './access'
import { checkDocs } from './docs-check'
import { beginSession, gateAtStop, type GateOptions } from './gate'
import { validateAgentLayer } from './layer'
import { riskOf } from './risky'
import { commandOf, parseShell, type ShellCommand } from './shell'

export type HookFormat = 'auto' | 'antigravity' | 'claude'

export interface HookPayload {
  hookEventName?: string
  hook_event_name?: string
  cwd?: string
  workspacePaths?: string[]
  // Antigravity PreToolUse / PostToolUse
  toolCall?: { id?: string; name?: string; args?: Record<string, unknown> }
  // Claude Code PreToolUse / PostToolUse
  tool_name?: string
  tool_input?: Record<string, unknown>
  // Antigravity Stop
  executionNum?: number
  terminationReason?: string
  fullyIdle?: boolean
  continuationActive?: boolean
  // Claude Code Stop
  stop_hook_active?: boolean
  session_id?: string
  background_tasks?: { type?: string; status?: string }[]
}

export interface PreToolHookOutput {
  decision: 'allow' | 'auto_approve' | 'deny' | 'ask' | 'force_ask' | 'deny_unless_prior_grant'
  reason?: string
}

export interface StopHookOutput {
  decision?: 'continue'
  reason?: string
  /** For the person, without giving the agent another turn. */
  notice?: string
}

export interface SessionStartHookOutput {
  injectSteps?: { systemMessage: { systemMessage: string; metadata?: Record<string, unknown> } }[]
}

// The shell guards read command text with a small shell reader (`./shell`): they stop the direct and common wrapped
// forms (`sudo`, `env`, `timeout`, `X=1`, subshells, substitutions, `sh -c`/`bash -c`/`script -qc`/`eval` scripts)
// and look at what a command writes, not at what it mentions. They are not a boundary (ADR 0038): a script file, a
// variable or an encoded command still gets through, so isolation and reviewing `.fellow/approvals.json` stay the
// real controls.
const NPM_MUTATING = new Set(['install', 'i', 'add', 'ci', 'run', 'run-script', 'test', 'exec', 'x', 'init', 'create', 'start', 'uninstall', 'remove', 'rm', 'update', 'up', 'rebuild'])
const DESTRUCTIVE_SQL = /\b(?:DROP\s+(?:TABLE|SCHEMA|DATABASE)|TRUNCATE\s+(?:TABLE\s+)?(?:ONLY\s+)?["\w])/i
// Commands whose arguments are text, not SQL that runs: a commit message, a search pattern or a printed note.
const TEXT_ONLY = new Set(['grep', 'rg', 'echo', 'printf', 'cat', 'head', 'tail', 'less', 'wc'])
const TEXT_ONLY_GIT = new Set(['commit', 'log', 'show', 'grep', 'diff', 'tag'])
const INLINE_WRITE = /\b(?:Bun\.write|writeFile(?:Sync)?|appendFile(?:Sync)?|createWriteStream|open\s*\()/
const PRIVATE_KEY_PATTERN = /-----BEGIN\s+(?:RSA\s+|EC\s+|DSA\s+|OPENSSH\s+|PGP\s+)?PRIVATE\s+KEY-----/

/** What a person approved: the list, and the access it vouches for. */
const isApprovalsPath = (path: string) => /(?:^|\/)approvals\.json$|(?:^|\/)\.fellow\/access\.json$/.test(path)
const isSecretEnvPath = (path: string) => /^\.env(?:\.(?:local|prod|production|staging))?(?:\.local)?$/.test(path.split('/').pop() ?? '')
const isMigrationPath = (path: string) => /(?:^|\/)migrations\/\d{4}_[^/]+\.sql$/.test(path)

/** The Fellow CLI as Bun is told to run it: by its name, by its package in any version (`@latest`), or by its file. */
const FELLOW_CLI = /^(?:fellow|@fellowframework\/cli)(?:@.+)?$|\/(?:bin\.ts|fellow)$|^bin\.ts$/

/**
 * The arguments given to the Fellow CLI, with the command first, when a shell command runs it (`fellow`, `bun fellow`,
 * `bun run fellow`, `bunx @fellowframework/cli@latest`, `bunx -p @fellowframework/cli fellow`, `bun .../bin.ts`).
 */
function fellowArgs(name: string, args: string[]): string[] | null {
  let rest = args
  if (name === 'bun' || name === 'bunx') {
    // Before the CLI come options of Bun, some with a value apart (`--cwd .`), and `-p` names the package and not what runs.
    let j = 0
    const isValue = () => j > 0 && /^-[^=]+$/.test(rest[j - 1]!) && (!FELLOW_CLI.test(rest[j]!) || /^(?:-p|--package)$/.test(rest[j - 1]!))
    while (j < rest.length && (rest[j] === 'run' || rest[j] === 'x' || rest[j]!.startsWith('-') || isValue())) j++
    if (!FELLOW_CLI.test(rest[j] ?? '')) return null
    rest = rest.slice(j + 1)
  } else if (name !== 'fellow') return null
  const out: string[] = []
  for (let j = 0; j < rest.length; j++) {
    if (rest[j] === '--cwd') j++
    else if (!/^--(?:cwd=|json$|pretty$)/.test(rest[j]!)) out.push(rest[j]!)
  }
  // The CLI takes as its command the first argument that is not an option, wherever it is.
  const at = out.findIndex((arg) => !arg.startsWith('-'))
  return at < 1 ? out : [out[at]!, ...out.toSpliced(at, 1)]
}

/** The script a command hands to another shell (`sh -c '...'`, `script -qc "..."`, `su -c`, `eval ...`), if any. */
function nestedScript(name: string, args: string[]): string | null {
  if (name === 'eval') return args.join(' ')
  if (['sh', 'bash', 'zsh', 'dash', 'ksh', 'su', 'script'].includes(name)) {
    for (let j = 0; j < args.length; j++) {
      if (/^-[a-zA-Z]*c[a-zA-Z]*$/.test(args[j]!) || args[j] === '--command') return args[j + 1] ?? null
      if (args[j]!.startsWith('--command=')) return args[j]!.slice('--command='.length)
    }
  }
  return null
}

/** Paths a command writes: redirection targets, `tee`, the destination of `cp`/`mv`, files edited in place or removed. */
function writtenPaths(command: ShellCommand, name: string, args: string[]): string[] {
  const paths = [...command.writes]
  const operands = args.filter((arg) => !arg.startsWith('-'))
  if (name === 'tee' || name === 'rm' || name === 'shred' || name === 'unlink' || name === 'truncate') paths.push(...operands)
  else if (['cp', 'mv', 'install', 'ln', 'rsync'].includes(name) && operands.length > 1) paths.push(operands.at(-1)!)
  else if ((name === 'sed' || name === 'perl') && args.some((arg) => /^-[a-zA-Z]*i/.test(arg) || arg.startsWith('--in-place'))) paths.push(...operands)
  else if (name === 'dd') paths.push(...args.filter((arg) => arg.startsWith('of=')).map((arg) => arg.slice(3)))
  return paths
}

/** `cp .env.example .env` where there is no `.env` yet. The example is the one beside it, which is in git: nothing secret is written or lost. */
function isFirstEnv(name: string, args: string[], root: string, line: ShellCommand[]): boolean {
  const [from, to, ...more] = args.filter((arg) => !arg.startsWith('-'))
  if (name !== 'cp' || !from || !to || more.length > 0) return false
  // After a `cd`, the paths are of a folder that is not known here.
  if (line.some((command) => /^(?:cd|pushd|popd)$/.test(commandOf(command.words).name))) return false
  return resolve(root, from) === join(dirname(resolve(root, to)), '.env.example') && !existsSync(resolve(root, to))
}

/** `rm` with both recursive and force (in any order or flag group) on `/`, `~` or `.git`. */
function isDestructiveRm(name: string, args: string[]): boolean {
  if (name !== 'rm') return false
  const flags = args.filter((arg) => arg.startsWith('-')).join(' ')
  const recursive = /(?:^|\s)-[a-zA-Z]*[rR]|--recursive\b/.test(flags)
  const force = /(?:^|\s)-[a-zA-Z]*f|--force\b/.test(flags)
  return recursive && force && args.some((arg) => /^(?:\/\*?$|~|(?:\.\/)?\.git(?:\/|$))/.test(arg))
}

function gitSubcommand(args: string[]): { sub: string; rest: string[] } {
  let j = 0
  while (j < args.length && args[j]!.startsWith('-')) j += args[j] === '-C' || args[j] === '-c' ? 2 : 1
  return { sub: args[j] ?? '', rest: args.slice(j + 1) }
}

/** Every simple command in a shell line, scripts handed to `sh -c` / `eval` included. */
function shellCommands(source: string, depth = 0): ShellCommand[] {
  const out: ShellCommand[] = []
  for (const command of parseShell(source)) {
    out.push(command)
    const { name, args } = commandOf(command.words)
    const nested = depth < 3 ? nestedScript(name, args) : null
    if (nested) out.push(...shellCommands(nested, depth + 1).map((inner) => ({ ...inner, pipeline: inner.pipeline + 100_000 * (depth + 1) + out.length })))
  }
  return out
}

function evaluateShellCommand(source: string, root: string, declared: string | null): PreToolHookOutput {
  const commands = shellCommands(source)
  const asks: PreToolHookOutput[] = []
  for (const command of commands) {
    const { name, args } = commandOf(command.words)
    const fellow = fellowArgs(name, args)
    if (fellow?.[0] === 'approve' && !(fellow[1] === 'list' && fellow.slice(2).every((arg) => /^--(?:pending|all)$/.test(arg)))) {
      return { decision: 'deny', reason: 'Human approvals (`fellow approve`) cannot be executed by an agent. Stop and ask a human to review and approve.' }
    }
    if (name === 'npx' || name === 'yarn' || name === 'pnpm' || name === 'node' || (name === 'npm' && NPM_MUTATING.has(args[0] ?? ''))) {
      return { decision: 'deny', reason: 'Fellow is Bun-only (no Node.js, npm, npx, yarn, or pnpm). Use `bun`, `bunx`, or `bun fellow` instead.' }
    }
    const inline = (name === 'bun' || name === 'deno') && args.some((arg) => arg === '-e' || arg === '--eval') ? args.join(' ') : ''
    const written = writtenPaths(command, name, args)
    if (written.some(isApprovalsPath) || (inline && INLINE_WRITE.test(inline) && /approvals\.json|\.fellow\/access\.json/.test(inline))) {
      return { decision: 'deny', reason: 'Agents cannot write `.fellow/approvals.json` or `.fellow/access.json`, from the shell either. Only a human may record approvals interactively via `fellow approve`.' }
    }
    if (fellow?.[0] === 'deploy' && !fellow.includes('--check')) {
      asks.push({ decision: 'force_ask', reason: '`fellow deploy` puts the commit in production, and that needs a person to confirm it.' })
    }
    const risk = riskOf(command, isSecretEnvPath, declared)
    if (risk) asks.push({ decision: 'force_ask', reason: risk })
    if (command.words.includes('migrate') && command.words.includes('--allow-destructive')) {
      asks.push({ decision: 'force_ask', reason: 'Destructive database migration (`--allow-destructive`) requires explicit human confirmation.' })
    }
    if (name === 'git') {
      const { sub, rest } = gitSubcommand(args)
      if ((sub === 'push' && rest.some((arg) => /^(?:--force(?:-with-lease)?(?:=.*)?|-[a-zA-Z]*f[a-zA-Z]*)$/.test(arg))) || (sub === 'reset' && rest.includes('--hard'))) {
        asks.push({ decision: 'force_ask', reason: 'Force-pushing or hard-resetting git history requires explicit human confirmation.' })
      }
    }
    if (isDestructiveRm(name, args)) {
      asks.push({ decision: 'force_ask', reason: 'Destructive recursive deletion on sensitive paths requires explicit human confirmation.' })
    }
    if (written.some(isSecretEnvPath) && !isFirstEnv(name, args, root, commands)) {
      asks.push({ decision: 'force_ask', reason: 'Changing a secret environment file from the shell requires explicit human confirmation.' })
    }
    const migration = written.find((path) => isMigrationPath(path) && existsSync(resolve(root, path)))
    if (migration) {
      asks.push({ decision: 'force_ask', reason: `Existing SQL migration "${migration}" may already be applied (Fellow migrations are immutable). Confirm or create a new numbered migration instead.` })
    }
  }
  // Destructive SQL is judged per pipeline: `echo "DROP TABLE x" | psql` runs it, a commit message or a grep does not.
  const pipelines = new Map<number, ShellCommand[]>()
  for (const command of commands) pipelines.set(command.pipeline, [...(pipelines.get(command.pipeline) ?? []), command])
  for (const members of pipelines.values()) {
    const text = members.map((command) => [...command.words, ...command.input].join(' ')).join(' | ')
    if (!DESTRUCTIVE_SQL.test(text)) continue
    const textOnly = members.every((command) => {
      const { name, args } = commandOf(command.words)
      return TEXT_ONLY.has(name) || (name === 'git' && TEXT_ONLY_GIT.has(gitSubcommand(args).sub))
    })
    if (!textOnly) asks.push({ decision: 'force_ask', reason: 'Destructive SQL statement (DROP/TRUNCATE) in a shell command requires explicit human confirmation.' })
  }
  return asks[0] ?? { decision: 'allow' }
}

export function isClaudePayload(payload: HookPayload, format: HookFormat = 'auto'): boolean {
  if (format === 'claude') return true
  if (format === 'antigravity') return false
  return (
    typeof payload.tool_name === 'string' ||
    typeof payload.stop_hook_active === 'boolean' ||
    typeof payload.hook_event_name === 'string'
  )
}

function extractTool(payload: HookPayload): { name: string; args: Record<string, unknown> } {
  const name = payload.toolCall?.name ?? payload.tool_name ?? ''
  const args = payload.toolCall?.args ?? payload.tool_input ?? {}
  return { name, args }
}

function extractWrittenText(args: Record<string, unknown>): string {
  const chunks: string[] = []
  for (const key of ['Content', 'Replacement', 'content', 'new_string']) {
    if (typeof args[key] === 'string') chunks.push(args[key] as string)
  }
  if (Array.isArray(args.Edits)) {
    for (const edit of args.Edits) {
      if (edit && typeof edit === 'object' && typeof (edit as { Replacement?: unknown }).Replacement === 'string') {
        chunks.push((edit as { Replacement: string }).Replacement)
      }
    }
  }
  if (Array.isArray(args.edits)) {
    for (const edit of args.edits) {
      if (edit && typeof edit === 'object' && typeof (edit as { new_string?: unknown }).new_string === 'string') {
        chunks.push((edit as { new_string: string }).new_string)
      }
    }
  }
  return chunks.join('\n')
}

function normalizeRelPath(rawPath: string, root: string): string {
  const abs = rawPath.startsWith('/') ? rawPath : resolve(root, rawPath)
  return relative(root, abs).split('\\').join('/')
}

/**
 * Deterministic `PreToolUse` gate:
 * - Denies agent self-approval (`fellow approve`), `.fellow/approvals.json` edits, Node/npm/yarn/pnpm commands, and raw private keys.
 * - Escalates (`force_ask`) destructive migrations/git/SQL, deploys, secrets, `.env` edits, and edits to existing SQL migration files.
 */
export function evaluatePreToolHook(payload: HookPayload, fallbackRoot: string): PreToolHookOutput {
  const root = payload.cwd ? resolve(payload.cwd) : fallbackRoot
  const { name, args } = extractTool(payload)

  if (name === 'run_command' || name === 'Bash') {
    const cmd = String(args.CommandLine ?? args.command ?? '').trim()
    // The command may run in a folder below the application, and the hook starts at its root.
    return cmd ? evaluateShellCommand(cmd, root, declaredDeploy(root) ?? declaredDeploy(fallbackRoot)) : { decision: 'allow' }
  }

  if (name === 'write_file' || name === 'edit_file' || name === 'Write' || name === 'Edit' || name === 'MultiEdit') {
    const rawPath = String(args.Path ?? args.file_path ?? '').trim()
    if (!rawPath) return { decision: 'allow' }
    const rel = normalizeRelPath(rawPath, root)
    const file = basename(rawPath)

    if (/(?:^|\/)\.fellow\/(?:approvals|access)\.json$/.test(rel)) {
      return {
        decision: 'deny',
        reason: `Agents cannot edit \`.fellow/${file}\`. Only a human may record approvals interactively via \`fellow approve\`.`,
      }
    }

    const written = extractWrittenText(args)
    if (PRIVATE_KEY_PATTERN.test(written) && !/(?:^|\/)tests?\//.test(rel)) {
      return {
        decision: 'deny',
        reason: `Refusing to write a private key material block into "${rel}". Keep secrets in environment variables or a secret manager.`,
      }
    }

    if ((file === '.env' || /^\.env\.(?:local|prod|production|staging)$/.test(file)) && !file.endsWith('.example')) {
      return {
        decision: 'force_ask',
        reason: `Editing secret environment file "${rel}" requires explicit human confirmation.`,
      }
    }

    const abs = rawPath.startsWith('/') ? rawPath : resolve(root, rawPath)
    if (/(?:^|\/)migrations\/\d{4}_[^/]+\.sql$/.test(rel) && existsSync(abs)) {
      return {
        decision: 'force_ask',
        reason: `Existing SQL migration "${rel}" may already be applied (Fellow migrations are immutable). Confirm or create a new numbered migration instead.`,
      }
    }
  }

  return { decision: 'allow' }
}

/** Formats a PreToolUse decision into Antigravity or Claude Code native JSON. */
export function formatPreToolHookOutput(result: PreToolHookOutput, claude: boolean): Record<string, unknown> {
  if (!claude) return result as unknown as Record<string, unknown>
  // In Claude Code, returning {} on allow preserves normal user permission prompts instead of auto-approving.
  if (result.decision === 'allow') return {}
  return {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: result.decision === 'deny' ? 'deny' : 'ask',
      ...(result.reason ? { permissionDecisionReason: result.reason } : {}),
    },
  }
}

function dirtyCodeOrDocFiles(root: string): string[] | null {
  if (!existsSync(join(root, '.git'))) return null
  const status = git(root, ['status', '--porcelain'])
  if (status?.exitCode !== 0) return null
  return status.stdout
    .split('\n')
    .map((line) => line.slice(3).trim())
    .filter((file) => file && !file.startsWith('.fellow/') && /\.(?:ts|tsx|vue|astro|sql|md|json)$/.test(file))
}

/** The project an agent is in: the one its hook runs in, when the agent went into one of its folders. */
function projectOf(payload: HookPayload, fallbackRoot: string): string {
  const cwd = payload.cwd ? resolve(payload.cwd) : fallbackRoot
  return cwd.startsWith(`${fallbackRoot}/`) && !existsSync(join(cwd, 'modules')) ? fallbackRoot : cwd
}

/** What can be judged by reading: the agent files, the architecture and the documents. And the access that waits for a person. */
async function readable(root: string, commands: Command[]): Promise<{ errors: Diagnostic[]; notice?: string }> {
  const errors = validateAgentLayer(root).diagnostics
  const docs = (scope: 'project' | 'framework') => errors.push(...checkDocs(root, commands, scope).diagnostics)
  let notice: string | undefined
  if (existsSync(join(root, 'modules'))) {
    const project = await loadProject(root)
    errors.push(...validateProject(project))
    const lines = project.diagnostics.some((d) => d.severity === 'error') ? [] : waiting(accessState(project))
    if (lines.length > 0) notice = `Waiting for you, before this can be built for production:\n${lines.slice(0, 6).map((line) => `- ${line}`).join('\n')}${lines.length > 6 ? `\n- and ${lines.length - 6} more` : ''}\nRun \`bun fellow approve\` in a terminal.`
    docs('project')
  } else if (existsSync(join(root, 'packages/core/package.json')) && existsSync(join(root, 'packages/cli/src/bin.ts'))) {
    docs('framework')
  } else if (['docs', 'AGENTS.md', '.agents', '.claude'].some((path) => existsSync(join(root, path)))) {
    docs('project')
  }
  return { errors: errors.filter((d) => d.severity === 'error'), notice }
}

/**
 * Deterministic `Stop` verification: an agent does not finish while the code, the documents or the agent files it changed
 * have errors. Without `gate`, what can be read is judged and the agent goes back once. With it, the check of the project
 * runs on what the session changed (`./gate`).
 */
export async function evaluateStopHook(payload: HookPayload, fallbackRoot: string, commands: Command[], gate?: GateOptions): Promise<StopHookOutput> {
  if (process.env.FELLOW_HOOK_SKIP_STOP === '1') return {}
  const again = payload.continuationActive === true || payload.stop_hook_active === true || (payload.executionNum ?? 0) > 0
  if (again && !gate) return {}
  if (payload.terminationReason && payload.terminationReason !== 'NO_TOOL_CALL') return {}
  if (payload.fullyIdle === false) return {}

  const root = projectOf(payload, fallbackRoot)
  if (gate) {
    let waits: string | undefined
    try {
      const { reason, notice } = await gateAtStop(root, { session: payload.session_id, again, background: payload.background_tasks }, gate, async () => {
        const { errors, notice } = await readable(root, commands)
        waits = notice
        return errors
      })
      if (reason) return { decision: 'continue', reason }
      const said = [notice, waits].filter(Boolean).join('\n')
      return said ? { notice: said } : {}
    } catch (cause) {
      // A hook that breaks lets the agent end, and nobody would know that nothing was checked.
      return { notice: `Fellow could not check what this session left: ${cause instanceof Error ? cause.message : String(cause)}. Run \`bun fellow check\` before you use it.` }
    }
  }
  // On clean workspaces (pure Q&A turns) exit immediately with zero overhead.
  const dirty = dirtyCodeOrDocFiles(root)
  if (dirty !== null && dirty.length === 0) return {}

  const { errors, notice } = await readable(root, commands)
  if (errors.length === 0) return notice ? { notice } : {}

  const summary = errors
    .slice(0, 6)
    .map((d) => `- [${d.id}]${d.file ? ` ${d.file}${d.line ? `:${d.line}` : ''}` : ''}: ${d.message}`)
    .join('\n')
  const more = errors.length > 6 ? `\n- ...and ${errors.length - 6} more.` : ''
  return {
    decision: 'continue',
    reason: `Fellow Stop verification gate found ${errors.length} error(s):\n${summary}${more}\nFix these issues and re-run verification before finishing.`,
  }
}

/** Formats a Stop decision into Antigravity (`decision: "continue"`) or Claude Code (`decision: "block"`) JSON. */
export function formatStopHookOutput(result: StopHookOutput, claude: boolean): Record<string, unknown> {
  if (!result.decision) return claude && result.notice ? { systemMessage: result.notice } : {}
  if (!claude) return result as unknown as Record<string, unknown>
  return { decision: 'block', ...(result.reason ? { reason: result.reason } : {}) }
}

/** `SessionStart`: keeps what was there before the agent, for the check at the end, and says what is wrong in `.agents/` or `.claude/`. */
export function evaluateSessionStartHook(payload: HookPayload, fallbackRoot: string): SessionStartHookOutput {
  const root = projectOf(payload, fallbackRoot)
  if (existsSync(join(root, 'modules'))) beginSession(root, payload.session_id)
  const { diagnostics } = validateAgentLayer(root)
  const errors = diagnostics.filter((d) => d.severity === 'error')
  if (errors.length === 0) return {}
  return {
    injectSteps: [
      {
        systemMessage: {
          systemMessage: `Fellow agent layer check found ${errors.length} configuration error(s) in .agents/ or .claude/. Run \`bun fellow agent:check\` to inspect and fix them.`,
          metadata: { source: 'fellow-session-start' },
        },
      },
    ],
  }
}

/** Formats a SessionStart hook response into Antigravity or Claude Code JSON. */
export function formatSessionStartHookOutput(result: SessionStartHookOutput, claude: boolean): Record<string, unknown> {
  const msg = result.injectSteps?.[0]?.systemMessage.systemMessage
  if (!msg) return {}
  if (!claude) return result as unknown as Record<string, unknown>
  return { hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: msg } }
}

/** Reads a JSON hook payload from stdin (returns `{}` if stdin is empty or non-JSON). */
export async function readHookStdin(): Promise<HookPayload> {
  if (process.stdin.isTTY) return {}
  const text = (await new Response(Bun.stdin.stream()).text()).trim()
  if (!text) return {}
  try {
    const parsed = JSON.parse(text)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as HookPayload) : {}
  } catch {
    return {}
  }
}
