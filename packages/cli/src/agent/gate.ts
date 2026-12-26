// What an agent leaves is checked before its turn ends (ADR 0060): `fellow hook stop --check`, and what it has to remember.
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import type { Diagnostic } from '@fellowframework/core'
import { STACK_BLUEPRINT_FILE } from '@fellowframework/core/project'
import { localFolder } from '../dev-secret'
import { git } from '../git'
import { EXIT } from '../runtime'
import { ACCESS_FILE } from './access'
import { APPROVALS_FILE } from './approvals'
import { hashContent, hashFile, hashFiles, type FileHashes } from './snapshot'
import { directoryHasTests, listTasks } from './tasks'
import { gitChangedFiles, type TestSummary } from './tests'

const BIN = join(import.meta.dir, '../bin.ts')
const VERIFIED = '.fellow/local/verified.json'
const SESSIONS = '.fellow/local/sessions'
/** How many times in a row an agent that keeps changing the code is sent back. Then the person is told, and decides. */
const ROUNDS = 5
const DAYS = 14
/** Work of the agent itself that goes on after its turn: what it leaves is not there yet. A `shell` may be `fellow dev`, which never ends. */
const STILL_WORKING = new Set(['subagent', 'workflow', 'teammate', 'cloud session'])

export interface GateOptions {
  /** Seconds that all of it may take. An agent does not wait for a hook that has no end, and nobody hears what it found. */
  limit: number
}

export interface GateInput {
  /** The session of the agent, when it says which one it is. */
  session?: string
  /** The agent goes on because a hook sent it back. */
  again: boolean
  /** What the agent itself still has running. */
  background?: { type?: string; status?: string }[]
}

export interface GateOutput {
  /** For the agent: what to fix before it ends. */
  reason?: string
  /** For the person. */
  notice?: string
}

interface Session {
  at: string
  head: string | null
  /** The content when the session began: what was already there is not its doing. Null when nobody said that it began. */
  files: FileHashes | null
  rounds: number
  /** The content that was refused the last time, and whether the check had no time to end. */
  told?: { content: string; slow: boolean }
}

interface Verified {
  check?: { code: string; strict: boolean }
  /** The task whose Evidence Report was written for this content. */
  evidence?: { code: string; task: string }
}

function read<T>(file: string): T | null {
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as T
  } catch {
    return null
  }
}

/** A folder that cannot be written costs one more check, and stops nothing. */
function keep(root: string, file: string, value: unknown): void {
  try {
    localFolder(root)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, `${JSON.stringify(value)}\n`)
  } catch {
    // Said above.
  }
}

/** What the check reads in `.fellow/`, that git keeps: the stack, and what people approved. */
const JUDGED = [STACK_BLUEPRINT_FILE, ACCESS_FILE, APPROVALS_FILE]
const contentOf = (root: string): FileHashes => ({
  ...hashFiles(root),
  ...Object.fromEntries(JUDGED.filter((file) => existsSync(join(root, file))).map((file) => [file, hashFile(join(root, file))])),
})
const digest = (files: FileHashes) => hashContent(JSON.stringify(files))
/** What the check judges. The prose is of `docs:check`, which takes no time. */
const codeOf = (files: FileHashes) => digest(Object.fromEntries(Object.entries(files).filter(([path]) => !path.endsWith('.md'))))

/** The content of the code, for `rememberVerified`: taken before the check, because what is written while it runs was not seen by it. */
export const codeDigest = (root: string): string => codeOf(contentOf(root))

/** Whether the project refuses warnings in one of its own scripts, as a new one does. */
export function asksForStrict(root: string): boolean {
  const scripts = read<{ scripts?: Record<string, string> }>(join(root, 'package.json'))?.scripts ?? {}
  return Object.values(scripts).some((script) => /\bfellow\s+check\b.*--strict\b/.test(script))
}

/** The check, or the report of a task, was made for exactly this content: who already ran it does not wait for it again. */
export function rememberVerified(root: string, verified: Verified): void {
  const file = join(root, VERIFIED)
  keep(root, file, { ...read<Verified>(file), ...verified })
}

const sessionFile = (root: string, id = 'agent') => join(root, SESSIONS, `${id.replace(/[^\w-]/g, '').slice(0, 80) || 'agent'}.json`)

/** Keeps where a session of an agent began. One that comes back, or whose context was compacted, keeps its own. */
export function beginSession(root: string, id: string | undefined): void {
  const file = sessionFile(root, id)
  if (id && existsSync(file)) return
  const head = git(root, ['rev-parse', '--verify', '-q', 'HEAD'])
  keep(root, file, { at: new Date().toISOString(), head: head?.exitCode === 0 ? head.stdout.trim() : null, files: contentOf(root), rounds: 0 } satisfies Session)
  const old = Date.now() - DAYS * 86_400_000
  for (const name of existsSync(dirname(file)) ? readdirSync(dirname(file)) : []) {
    const other = join(dirname(file), name)
    if (name !== basename(file) && statSync(other).mtimeMs < old) rmSync(other, { force: true })
  }
}

/** The newest task planned in this session, or still to commit: the work it describes is going on. */
function taskGoingOn(root: string, since: number): string | undefined {
  const pending = git(root, ['status', '--porcelain', '--untracked-files=all', '--', '.fellow/tasks'])?.stdout ?? ''
  return listTasks(root).filter((id) => pending.includes(`.fellow/tasks/${id}/`) || statSync(join(root, '.fellow/tasks', id, 'plan.json')).mtimeMs > since).at(-1)
}

interface Run {
  exitCode: number
  data: { tests?: TestSummary | null; status?: string; reasons?: string[]; report?: { markdown: string }; system?: { queries?: { checked: number }; notVerified?: { reason: string }[] } } | null
  diagnostics: Diagnostic[]
}

/** Runs the CLI in a group of its own, so that the tests it started end with it. Null when the time was over. */
async function run(root: string, args: string[], seconds: number): Promise<Run | null> {
  if (seconds <= 0) return null
  const child = Bun.spawn([process.execPath, BIN, '--json', '--cwd', root, ...args], { cwd: root, stdin: 'ignore', stdout: 'pipe', stderr: 'ignore', detached: true, env: { ...process.env, FELLOW_INVOKER: 'hook' } })
  const stop = () => {
    try {
      process.kill(-child.pid, 'SIGKILL')
    } catch {
      // It has just ended.
    }
  }
  // Who gives up on the hook gives up on what it started.
  const interrupted = () => {
    stop()
    process.exit(EXIT.FAILED)
  }
  const signals = ['SIGTERM', 'SIGINT', 'SIGHUP'] as const
  for (const signal of signals) process.on(signal, interrupted)
  let timer: Timer | undefined
  // The answer does not wait for the output to close: a process that left the group may still have it open.
  const late = new Promise<null>((resolve) => {
    timer = setTimeout(() => {
      stop()
      resolve(null)
    }, seconds * 1000)
  })
  try {
    const ended = await Promise.race([Promise.all([new Response(child.stdout).text(), child.exited]), late])
    if (!ended) return null
    const [output, exitCode] = ended
    const line = output.split('\n').find((text) => text.startsWith('{'))
    if (!line) throw new Error(`\`fellow ${args.join(' ')}\` ended with ${exitCode} and answered nothing`)
    const { data = null, diagnostics = [] } = JSON.parse(line) as Partial<Run>
    return { exitCode, data, diagnostics }
  } finally {
    clearTimeout(timer)
    for (const signal of signals) process.off(signal, interrupted)
  }
}

const ofTheEnvironment = ({ id }: Diagnostic) => id.startsWith('FW-ENV-')
const notReady = ({ exitCode, data }: Run) => exitCode === EXIT.ENVIRONMENT || ['environment', 'infrastructure'].includes(data?.tests?.category ?? '')

const place = ({ id, file, line }: Diagnostic) => `[${id}]${file ? ` ${file}${line ? `:${line}` : ''}` : ''}`

/** What the agent reads: the problems, and which of them are in files that nobody changed since the session began. */
export function sendBackText(problems: Diagnostic[], command: string, files: FileHashes, before: FileHashes | null): string {
  const untouched = ({ file }: Diagnostic) => !!file && files[file] !== undefined && files[file] === before?.[file]
  const lines = problems.slice(0, 8).map((problem) => `- ${place(problem)}${untouched(problem) ? ' (not changed since this session began)' : ''}: ${problem.message}${problem.suggestion ? `\n  fix: ${problem.suggestion}` : ''}`)
  return [
    'Fellow checked what you leave, and it does not pass:',
    ...lines,
    ...(problems.length > lines.length ? [`- and ${problems.length - lines.length} more: \`${command}\``] : []),
    'Fix what your change caused and end again: the check runs by itself.',
    // The files say what changed since the session began, and not who changed it.
    'What you did not write, or an answer that you need first: say it and end. With nothing changed you are not sent back twice.',
  ].join('\n')
}

/** What the person reads when the agent ended without fixing them. */
const leftText = (problems: Diagnostic[], command: string) =>
  ['The agent ended, and what it left does not pass:', ...problems.slice(0, 3).map((problem) => `- ${place(problem)}: ${problem.message}`), ...(problems.length > 3 ? [`- and ${problems.length - 3} more`] : []), `Run \`${command}\` before you use it.`].join('\n')

/** For the person: what was seen, and what was not. */
function passed({ data }: Run): string {
  const { tests, system } = data ?? {}
  const seen = [
    'architecture, types and linter',
    tests?.tests ? `${tests.tests} test(s)` : 'no test covers it',
    ...(tests?.contracts ? [`${tests.contracts.checked.length} route(s) called with drawn values`] : []),
    ...(system?.queries?.checked ? [`${system.queries.checked} queries against the database`] : []),
  ]
  const missing = system?.notVerified?.[0]
  return `Fellow checked what changed, and it passes: ${seen.join(', ')}.${missing ? ` Not checked: the queries, because ${missing.reason}.` : ''}`
}

/**
 * Runs, on what the session changed, the check that the CI runs, unless it already passed for exactly this content, and
 * writes the Evidence Report of the task that is going on. What the agent can fix goes back to it: `quick` has what was
 * found without running anything. The rest is said to the person: no database, a plan to finish, an approval to give.
 */
export async function gateAtStop(root: string, input: GateInput, options: GateOptions, quick: () => Promise<Diagnostic[]>): Promise<GateOutput> {
  if (input.background?.some(({ type, status }) => STILL_WORKING.has(type ?? '') && status === 'running')) return {}
  const started = performance.now()
  // As rigorous as the check of the project. Where there is no test, asking for one would never pass.
  const strict = asksForStrict(root)
  const command = `bun fellow check${strict ? ' --strict' : ''}${directoryHasTests(root) ? ' --tests' : ''}`
  const left = () => options.limit - (performance.now() - started) / 1000
  const files = contentOf(root)
  const [all, code] = [digest(files), codeOf(files)]
  const session: Session = read<Session>(sessionFile(root, input.session)) ?? { at: new Date().toISOString(), head: null, files: null, rounds: 0 }
  // Nobody said that the session began: what git calls changed is what it did.
  if (session.files ? digest(session.files) === all : gitChangedFiles(root)?.length === 0) return {}

  const verified = read<Verified>(join(root, VERIFIED)) ?? {}
  const passes = verified.check?.code === code && (verified.check.strict || !strict)
  const told = session.told?.content === all ? session.told : undefined
  if (told && !input.again) return passes ? {} : { notice: `What this session left does not pass yet: \`${command}\`.` }

  const tooSlow = `The check of what changed takes more than ${options.limit} s, and this hook does not wait longer.`
  if (told?.slow && !passes) return { notice: `${tooSlow} Run \`${command}\` before you use what the agent left.` }
  const rounds = input.again ? session.rounds : 0
  const refuse = (toAgent: string, toPerson: string, slow = false): GateOutput => {
    keep(root, sessionFile(root, input.session), { ...session, rounds: rounds + 1, told: { content: all, slow } } satisfies Session)
    // It changed nothing after it was told, or changed and changed and it still does not pass.
    return told || rounds >= ROUNDS ? { notice: toPerson } : { reason: toAgent }
  }
  const judge = (found: Diagnostic[]) => {
    const problems = found.toSorted((a, b) => Number(b.severity === 'error') - Number(a.severity === 'error'))
    return refuse(sendBackText(problems, command, files, session.files), leftText(problems, command))
  }

  const found = await quick()
  if (found.length > 0) return judge(found)
  if (session.files && codeOf(session.files) === code) return {}

  let notice: string | undefined
  if (!passes) {
    const since = session.head && git(root, ['cat-file', '-e', `${session.head}^{commit}`])?.exitCode === 0 ? ['--since', session.head] : []
    const check = await run(root, ['check', '--tests', '--affected', ...since, ...(strict ? ['--strict'] : [])], left())
    if (!check) return refuse(`${tooSlow} Run \`${command}\`, fix what it finds, and end after it passes.`, `${tooSlow} Run \`${command}\` before you use what the agent left.`, true)
    const problems = check.diagnostics.filter((problem) => (problem.severity === 'error' || (strict && problem.severity === 'warning')) && !(notReady(check) && ofTheEnvironment(problem)))
    if (problems.length > 0) return judge(problems)
    if (check.exitCode !== EXIT.OK) {
      const problem = check.diagnostics.find(({ severity }) => severity === 'error')
      return { notice: `Fellow could not check all of what changed: ${problem ? `${problem.message} ${problem.suggestion ?? ''}`.trim() : `\`${command}\` ended with ${check.exitCode}.`}` }
    }
    rememberVerified(root, { check: { code, strict } })
    notice = passed(check)
  }

  const task = taskGoingOn(root, Date.parse(session.at))
  if (task && !(verified.evidence?.code === code && verified.evidence.task === task)) {
    // It runs every test, and may find in another module what this change broke.
    const report = await run(root, ['task:evidence', task], left())
    const broken = report && !notReady(report) ? report.diagnostics.filter(({ id, severity }) => severity === 'error' && !id.startsWith('FW-TASK-')) : []
    if (broken.length > 0) return judge(broken)
    const { status, reasons = [], report: written } = report?.data ?? {}
    notice = [notice, written ? `Evidence Report of ${task}, ${status}: ${written.markdown}${reasons.length > 0 ? `. ${reasons.join(' ')}` : ''}` : `The Evidence Report takes longer than this hook waits: \`bun fellow task:evidence ${task}\`.`].filter(Boolean).join('\n')
  }
  return notice ? { notice } : {}
}
