import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { closeDb, dbHealth, getEnv, getPool, resetEnv, type Diagnostic } from '@fellowframework/core'
import { loadProject, type Project } from '@fellowframework/core/project'
import type { ContractsReport } from '@fellowframework/core/testing'
import { moduleOfFile } from './snapshot'
import { git } from '../git'

export interface TestCase {
  name: string
  /** `describe` blocks, joined with " > ". Empty for top-level tests. */
  suite: string
  file: string
  line: number
  status: 'pass' | 'fail' | 'skip'
  timeMs: number
  message?: string
}

export interface TestSummary {
  /**
   * `pass`: every test passed. `code`: tests ran and failed. `environment`: tests could not run
   * (configuration, database). `infrastructure`: tests failed because a service broke during the run.
   */
  category: 'pass' | 'code' | 'environment' | 'infrastructure'
  tests: number
  failures: number
  skipped: number
  files: string[]
  failed: { name: string; file: string; line?: number; message?: string }[]
  cases?: TestCase[]
  output?: string
  /** What `app.checkContracts()` verified during the run, over every test that called it. */
  contracts?: Pick<ContractsReport, 'checked' | 'notVerified' | 'undeclared' | 'failures'>
}

/** PostgreSQL out of connections: whatever fails after this in the run may be a consequence. */
const EXHAUSTED = /too many clients already|remaining connection slots are reserved/i
const INFRASTRUCTURE = /ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|ERR_POSTGRES_CONNECTION|Failed to connect to \S+:\d+|Connection terminated|too many clients|remaining connection slots|the database system is (starting|shutting)/i

const decode = (value: string) => value.replace(/&#(\d+);/g, (_, code: string) => String.fromCharCode(Number(code))).replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')
const attribute = (tag: string, name: string) => {
  const match = new RegExp(`\\b${name}="([^"]*)"`).exec(tag)
  return match ? decode(match[1]!) : undefined
}

/** Parses bun's JUnit report into test cases. */
export function parseJunit(xml: string): TestCase[] {
  const cases: TestCase[] = []
  for (const match of xml.matchAll(/<testcase\b([^>]*?)(\/>|>([\s\S]*?)<\/testcase>)/g)) {
    const tag = match[1]!
    const body = match[3] ?? ''
    const failure = /<failure\b([^>]*)\/?>(?:([\s\S]*?)<\/failure>)?/.exec(body)
    const skipped = /<skipped\b/.test(body)
    cases.push({
      name: attribute(tag, 'name') ?? '',
      suite: (attribute(tag, 'classname') ?? '').replace(/ &gt; /g, ' > '),
      file: attribute(tag, 'file') ?? '',
      line: Number(attribute(tag, 'line') ?? 0),
      status: failure ? 'fail' : skipped ? 'skip' : 'pass',
      timeMs: Math.round(Number(attribute(tag, 'time') ?? 0) * 1000),
      ...(failure && { message: (attribute(failure[1]!, 'message') ?? decode(failure[2] ?? '')).trim().slice(0, 1000) }),
    })
  }
  return cases
}

export const fullName = (test: { suite: string; name: string }) => (test.suite ? `${test.suite} > ${test.name}` : test.name)

function parseEnvFile(file: string): Record<string, string> {
  if (!existsSync(file)) return {}
  const parsed: Record<string, string> = {}
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    const match = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line)
    if (!match) continue
    let value = match[2]!
    if (/^(['"]).*\1$/.test(value)) value = value.slice(1, -1)
    else value = value.replace(/\s+#.*$/, '')
    parsed[match[1]!] = value
  }
  return parsed
}

/**
 * Builds the environment for running project tests: `.env.test` overrides values that Bun auto-loaded from `.env`
 * into the CLI process, while still allowing explicit shell overrides (e.g. `DATABASE_URL=... fellow test`) to win.
 */
export function resolveTestEnv(root: string, baseEnv: NodeJS.ProcessEnv = process.env): Record<string, string | undefined> {
  const testFile = parseEnvFile(join(root, '.env.test'))
  const devFile = parseEnvFile(join(root, '.env'))
  const env: Record<string, string | undefined> = { ...baseEnv }
  for (const [key, value] of Object.entries(testFile)) {
    if (!(key in baseEnv) || baseEnv[key] === undefined || (key in devFile && baseEnv[key] === devFile[key])) {
      env[key] = value
    }
  }
  // The other ways into the database of `.env` do not lead to the one of the tests. Empty, and not left out: `bun test` reads
  // `.env` again, and gives whatever is missing.
  if (devFile.DATABASE_URL !== undefined && env.DATABASE_URL !== devFile.DATABASE_URL) {
    for (const key of ['FELLOW_MIGRATE_DATABASE_URL', 'DATABASE_DIRECT_URL']) if (!(key in testFile) && devFile[key] && env[key] === devFile[key]) env[key] = ''
  }
  return env
}

/** The reports `app.checkContracts()` left, one per line, as one. `broken`: the failures of the tests that do not judge them on their own. */
function readContracts(file: string): { contracts?: TestSummary['contracts']; broken: ContractsReport['failures'] } {
  if (!existsSync(file)) return { broken: [] }
  const reports = readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line) as ContractsReport & { reportOnly?: boolean })
  return {
    contracts: {
      checked: reports.flatMap((report) => report.checked),
      notVerified: reports.flatMap((report) => report.notVerified),
      undeclared: reports.flatMap((report) => report.undeclared),
      failures: reports.flatMap((report) => report.failures),
    },
    broken: reports.filter((report) => !report.reportOnly).flatMap((report) => report.failures),
  }
}

/** What the tests of contracts reached, in words: a green run says nothing of a route that refused every case it received. */
export function contractsInWords({ checked, notVerified, failures }: NonNullable<TestSummary['contracts']>, list = 0): string {
  const open = new Map(notVerified.map(({ route, reason }) => [route, reason]))
  const broken = new Set(failures.map(({ route }) => route))
  const routes = new Set([...checked.map(({ route }) => route), ...open.keys()])
  const whole = [...routes].filter((route) => !open.has(route) && !broken.has(route)).length
  const cases = checked.reduce((sum, route) => sum + route.cases, 0)
  const head = `Contracts: ${whole}/${routes.size} route(s) verified, with ${cases} drawn case(s)${broken.size > 0 ? `, and ${broken.size} broken` : ''}.`
  if (open.size === 0) return head
  if (list === 0) return `${head} \`fellow test\` says what the others need.`
  const said = [...open].slice(0, list).map(([route, reason]) => `  ${route}: ${reason}`)
  return [`${head} Not verified, or only who may call and what is refused:`, ...said, ...(open.size > list ? [`  and ${open.size - list} more, in \`--json\``] : [])].join('\n')
}

/** How the message of `app.checkContracts()` begins when a route does not keep its contract. */
const BROKEN_CONTRACT = /^\d+ of \d+ route\(s\) do not keep their contract:/

/**
 * One diagnostic for each route that does not keep its contract, in its file. The values are drawn again in the next run,
 * which may well pass: the input, the reason and what repeats the case have to be here.
 */
function brokenContracts(project: Project, failures: ContractsReport['failures']): Diagnostic[] {
  const files = new Map(project.modules.flatMap((module) => module.routes.map((route) => [route.contract.id, route.file] as const)))
  return failures.map(({ route, message, input, cause, replay }) => ({
    id: 'FW-TEST-002',
    severity: 'error',
    rule: 'tests-pass',
    file: files.get(route),
    message: `${route} ${message}${Object.entries(input).map(([source, value]) => `, ${source} ${JSON.stringify(value).slice(0, 500)}`).join('')}.${cause ? ` Cause: ${cause}.` : ''}`,
    suggestion: replay ? `\`replay: '${replay}'\` in the options of \`app.checkContracts()\` repeats only this case.` : 'Run the test of contracts of the module again.',
    data: { route, input, ...(cause && { cause }), ...(replay && { replay }) },
  }))
}

async function spawnCapture(root: string, command: string[], env: Record<string, string | undefined> = process.env) {
  const child = Bun.spawn(command, { cwd: root, stdout: 'pipe', stderr: 'pipe', stdin: 'ignore', env })
  const [stdout, stderr] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()])
  return { exitCode: await child.exited, stdout, stderr }
}

/** Connections each test process needs to work: one for a transaction, one outside it, one to listen, one spare. */
const MIN_POOL = 4
/** And one apart from the pool, for what a transaction has written outside it (`audit`). */
const APART = 1
const DEFAULT_POOL = 10

/**
 * Splits the free connections of the server among the parallel test processes. Each one opens up to
 * `FELLOW_DB_POOL_MAX` (10 by default), so one per CPU core asks for more than PostgreSQL's default of 100 allows.
 */
export function parallelPlan(requested: number, freeConnections: number): { workers: number; pool: number } {
  // A tenth stays free for whoever else uses the server.
  const usable = Math.max(MIN_POOL + APART, Math.floor(freeConnections * 0.9))
  const workers = Math.max(1, Math.min(requested, Math.floor(usable / (MIN_POOL + APART))))
  return { workers, pool: Math.min(DEFAULT_POOL, Math.floor(usable / workers) - APART) }
}

async function freeConnections(): Promise<number> {
  const [row] = (await getPool()`
    select current_setting('max_connections')::int - current_setting('superuser_reserved_connections')::int
      - current_setting('reserved_connections')::int - coalesce((select sum(numbackends) from pg_stat_database), 0)::int as free`) as { free: number }[]
  return row!.free
}

/** Checks that the services tests depend on are reachable before running them, and reads what a parallel run may use. */
async function prepareEnvironment(project: Project, testEnv: Record<string, string | undefined>, parallel: boolean): Promise<{ problem: string | null; free?: number }> {
  if (!project.modules.some((module) => module.migrations.length > 0)) return { problem: null }
  const previous = new Map<string, string | undefined>()
  for (const [key, value] of Object.entries(testEnv)) {
    if (process.env[key] !== value) {
      previous.set(key, process.env[key])
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
  if (previous.size > 0) resetEnv()
  try {
    if (!getEnv().DATABASE_URL) return { problem: 'DATABASE_URL is not set.' }
    const health = await dbHealth()
    if (!health.ok) return { problem: `Database is unreachable: ${health.error}` }
    return { problem: null, ...(parallel && { free: await freeConnections() }) }
  } catch (cause) {
    return { problem: (cause as Error).message }
  } finally {
    await closeDb()
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    if (previous.size > 0) resetEnv()
  }
}

/** What a test says when the application asks for a variable that nobody set (`requireEnv`). */
const UNSET = /^Environment variable (\w+) is required\./
/** What Bun writes in the place of the name of a test: a `beforeAll` or an `afterAll`, and a file that does not load. */
const OUTSIDE_A_TEST = /^\((?:unnamed|unhandled error)\)$/

const EXHAUSTED_ADVICE = 'PostgreSQL ran out of connections during the run, so this result says nothing about the code. Close other clients, lower FELLOW_DB_POOL_MAX or raise max_connections, then rerun.'

export interface RunTestsOptions {
  /** Test files or bun test filters. Empty: every test. */
  files?: string[]
  /** Extra arguments passed to `bun test`. */
  extra?: string[]
  /** Run test files in parallel using Bun's `--parallel` worker processes (`true` uses CPU cores). */
  parallel?: boolean | number
  /** Compile the tests and what they import ahead of time, as `fellow build` does, and run that. */
  aot?: boolean
  /** Include every test case in the summary. */
  cases?: boolean
  /** Keep the tail of the runner output for failures. */
  output?: boolean
}

/**
 * The files that the tests load by a path made while they run, which compiled code refuses: with a constant path to each
 * one, the compiler finds them, as the build of production does. Returns the file for `--preload`.
 */
function writeFileList(root: string, files: string[]): string {
  const path = join(root, '.fellow', 'local', 'aot-files.ts')
  const paths = [...new Set([...files, 'app.ts'])].filter((file) => existsSync(join(root, file))).sort().map((file) => [join(root, file), `../../${file}`])
  try {
    paths.push([Bun.resolveSync('fast-check', root), 'fast-check'])
  } catch {
    // Without it, the tests of contracts say what to install.
  }
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, `// Written by \`fellow test --aot\`.\nimport { setFiles } from '@fellowframework/core/project'\n\nsetFiles({\n${paths.map(([at, from]) => `  ${JSON.stringify(at)}: () => import(${JSON.stringify(from)}),\n`).join('')}})\n`)
  return path
}

export async function runTests(root: string, options: RunTestsOptions = {}): Promise<{ summary: TestSummary; diagnostics: Diagnostic[] }> {
  const loaded = new Set<string>()
  const project = await loadProject(root, { onFile: (file) => loaded.add(file) })
  const empty = { tests: 0, failures: 0, skipped: 0, files: [], failed: [] }
  const testEnv = resolveTestEnv(root)
  const { problem, free } = await prepareEnvironment(project, testEnv, !!options.parallel)
  if (problem) {
    return {
      summary: { category: 'environment', ...empty },
      diagnostics: [{ id: 'FW-ENV-002', severity: 'error', rule: 'environment-ready', message: `Tests were not run. ${problem}`, suggestion: 'Run `fellow doctor` and fix the environment. This is not a code failure.' }],
    }
  }
  // Bun writes no report when it stops before the first test, and the one of an earlier run would pass for this one.
  const written = join(root, '.fellow', `test-results-${process.pid}.xml`)
  mkdirSync(dirname(written), { recursive: true })
  const contractsFile = join(root, '.fellow', 'contracts.jsonl')
  rmSync(contractsFile, { force: true })
  testEnv.FELLOW_CONTRACTS_REPORT = contractsFile
  const parallel: string[] = []
  if (options.parallel) {
    const requested = options.parallel === true ? navigator.hardwareConcurrency : options.parallel
    const plan = free === undefined ? { workers: requested, pool: undefined } : parallelPlan(requested, free)
    parallel.push(`--parallel=${plan.workers}`)
    if (plan.pool !== undefined) testEnv.FELLOW_DB_POOL_MAX ??= String(plan.pool)
  }
  const run = await spawnCapture(root, ['bun', 'test', '--reporter=junit', `--reporter-outfile=${written}`, ...(options.aot ? ['--aot', '--preload', writeFileList(root, [...loaded, ...project.modules.flatMap((module) => module.runtime)])] : []), ...parallel, ...(options.extra ?? []), ...(options.files ?? [])], testEnv)
  const cases = existsSync(written) ? parseJunit(readFileSync(written, 'utf8')) : []
  if (existsSync(written)) renameSync(written, join(root, '.fellow', 'test-results.xml'))
  const { contracts, broken } = readContracts(contractsFile)
  const failedCases = cases.filter((test) => test.status === 'fail')
  // Out of connections, a test fails for want of data, a file that cannot start leaves no test in the report at all, and
  // the reason may only be in the output: nothing in such a run says that the code is wrong.
  const exhausted = run.exitCode !== 0 && (failedCases.some((test) => EXHAUSTED.test(test.message ?? '')) || EXHAUSTED.test(run.stderr))
  const isInfrastructure = (test: TestCase) => exhausted || INFRASTRUCTURE.test(test.message ?? '')
  const infrastructure = exhausted || (failedCases.length > 0 && failedCases.every(isInfrastructure))
  // A file that could not start for want of a variable. What fails in it outside a test, such as closing what never opened, comes from that; a test does not.
  const unset = new Map(failedCases.flatMap((test) => (UNSET.test(test.message ?? '') ? [[test.file, UNSET.exec(test.message!)![1]!] as const] : [])))
  const unready = unset.size > 0 && failedCases.every((test) => UNSET.test(test.message ?? '') || (unset.has(test.file) && OUTSIDE_A_TEST.test(test.name)))
  const summary: TestSummary = {
    category: run.exitCode === 0 ? 'pass' : unready ? 'environment' : infrastructure ? 'infrastructure' : 'code',
    tests: cases.length,
    failures: failedCases.length,
    skipped: cases.filter((test) => test.status === 'skip').length,
    files: [...new Set(cases.map((test) => test.file))].sort(),
    failed: failedCases.map((test) => ({ name: fullName(test), file: test.file, line: test.line, message: test.message })),
    ...(options.cases && { cases }),
    ...(contracts && { contracts }),
    ...(options.output && run.exitCode !== 0 && { output: (run.stderr || run.stdout).slice(-4000) }),
  }
  const diagnostics: Diagnostic[] =
    run.exitCode === 0
      ? []
      : unready
        ? [{ id: 'FW-ENV-002', severity: 'error', rule: 'environment-ready', message: `${new Set(unset.values()).size > 1 ? 'Variables are' : 'A variable is'} not set: ${[...new Set(unset.values())].sort().join(', ')}. Without it, these tests cannot start: ${[...unset.keys()].join(', ')}.`, suggestion: 'Set it in `.env`, or in `.env.test`. `fellow doctor` says what else is missing. This is not a code failure.' }]
      : failedCases.length > 0
        ? [...brokenContracts(project, broken), ...failedCases.filter((test) => broken.length === 0 || !BROKEN_CONTRACT.test(test.message ?? '')).map((test) => ({
            id: isInfrastructure(test) ? 'FW-ENV-005' : 'FW-TEST-002',
            severity: 'error' as const,
            rule: isInfrastructure(test) ? 'infrastructure-available' : 'tests-pass',
            file: test.file,
            line: test.line || undefined,
            message: `Test failed: ${fullName(test)}${test.message ? ` — ${test.message.split('\n')[0]}` : ''}`,
            suggestion: exhausted ? EXHAUSTED_ADVICE : isInfrastructure(test) ? 'A service became unavailable during the run. Check it with `fellow doctor`, then rerun.' : `Run \`bun test ${test.file}\` to see the failure.`,
          }))]
        : exhausted
          ? [{ id: 'FW-ENV-005', severity: 'error', rule: 'infrastructure-available', message: 'PostgreSQL ran out of connections during the test run.', suggestion: EXHAUSTED_ADVICE }]
          : [{ id: 'FW-TEST-002', severity: 'error', rule: 'tests-pass', message: cases.length === 0 ? `No test ran: ${whyNone(run.stderr)}` : `No test failed, and \`bun test\` ended with exit code ${run.exitCode}.`, suggestion: 'Run `bun test` to see the output.' }]
  return { summary, diagnostics }
}

/** What Bun says when it stops before the first test: a file that is not there, a `preload` that fails. */
const whyNone = (stderr: string): string =>
  stderr
    .split('\n')
    .map((line) => line.trim())
    // Bun writes the name of the file first for a person (`a.test.ts:`) and for GitHub (`::group::a.test.ts:`), and not for an agent.
    .filter((line) => line && !/^(?:bun test v|note:|\d+ files? were searched|::|\S+\.[cm]?[jt]sx?:$)/.test(line))
    .slice(0, 3)
    .join(' ')
    .slice(0, 400) || 'Bun said nothing.'

/** Test files that failed in the last recorded run. */
export function lastFailedFiles(root: string): string[] {
  const report = join(root, '.fellow', 'test-results.xml')
  if (!existsSync(report)) return []
  return [...new Set(parseJunit(readFileSync(report, 'utf8')).filter((test) => test.status === 'fail').map((test) => test.file))]
}

/**
 * Tests affected by a set of changed files: tests of the modules that changed and of every module
 * depending on them, directly or transitively. Changes outside modules affect every test.
 */
export function affectedTests(project: Project, changed: string[]): { all: boolean; modules: string[]; files: string[] } {
  const allTests = project.modules.flatMap((module) => module.tests.map((test) => test.file))
  const touched = new Set<string>()
  let all = false
  for (const file of changed) {
    const module = moduleOfFile(file)
    if (module) touched.add(module)
    // The notes of Fellow and the files of the agents (`.fellow/`, `.agents/`) are not the application.
    else if (/\.(ts|tsx|vue|sql|json)$/.test(file) && !/^(?:docs\/|\.)/.test(file) && file !== 'src/fellow.gen.ts') all = true
  }
  if (all) return { all: true, modules: project.modules.map((module) => module.id), files: allTests }
  const dependents = new Map<string, string[]>()
  for (const module of project.modules) {
    for (const dependency of Object.keys(module.manifest?.dependencies ?? {})) dependents.set(dependency, [...(dependents.get(dependency) ?? []), module.id])
  }
  const queue = [...touched]
  while (queue.length) for (const next of dependents.get(queue.shift()!) ?? []) if (!touched.has(next)) touched.add(next), queue.push(next)
  const modules = project.modules.filter((module) => touched.has(module.id))
  return { all: false, modules: modules.map((module) => module.id), files: modules.flatMap((module) => module.tests.map((test) => test.file)) }
}

/** Files changed according to git (working tree and index against `ref`, plus untracked files). */
export function gitChangedFiles(root: string, ref = 'HEAD'): string[] | null {
  const diff = git(root, ['diff', '--name-only', '--relative', ref, '--', '.'])
  if (diff?.exitCode !== 0) return null
  const untracked = git(root, ['ls-files', '--others', '--exclude-standard', '--', '.'])
  return [...new Set(`${diff.stdout}\n${untracked?.stdout ?? ''}`.split('\n').filter(Boolean))].sort()
}
