import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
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
  contracts?: Pick<ContractsReport, 'checked' | 'notVerified' | 'undeclared'> & { failures: { route: string; message: string }[] }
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
      ...(failure && { message: decode(attribute(failure[1]!, 'message') ?? failure[2] ?? '').trim().slice(0, 1000) }),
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

/** The reports `app.checkContracts()` left, one per line, as one. */
function readContracts(file: string): TestSummary['contracts'] {
  if (!existsSync(file)) return undefined
  const reports = readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line) as ContractsReport)
  return {
    checked: reports.flatMap((report) => report.checked),
    notVerified: reports.flatMap((report) => report.notVerified),
    undeclared: reports.flatMap((report) => report.undeclared),
    failures: reports.flatMap((report) => report.failures.map(({ route, message }) => ({ route, message }))),
  }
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

const EXHAUSTED_ADVICE = 'PostgreSQL ran out of connections during the run, so this result says nothing about the code. Close other clients, lower FELLOW_DB_POOL_MAX or raise max_connections, then rerun.'

export interface RunTestsOptions {
  /** Test files or bun test filters. Empty: every test. */
  files?: string[]
  /** Extra arguments passed to `bun test`. */
  extra?: string[]
  /** Run test files in parallel using Bun's `--parallel` worker processes (`true` uses CPU cores). */
  parallel?: boolean | number
  /** Include every test case in the summary. */
  cases?: boolean
  /** Keep the tail of the runner output for failures. */
  output?: boolean
}

export async function runTests(root: string, options: RunTestsOptions = {}): Promise<{ summary: TestSummary; diagnostics: Diagnostic[] }> {
  const project = await loadProject(root)
  const empty = { tests: 0, failures: 0, skipped: 0, files: [], failed: [] }
  const testEnv = resolveTestEnv(root)
  const { problem, free } = await prepareEnvironment(project, testEnv, !!options.parallel)
  if (problem) {
    return {
      summary: { category: 'environment', ...empty },
      diagnostics: [{ id: 'FW-ENV-002', severity: 'error', rule: 'environment-ready', message: `Tests were not run. ${problem}`, suggestion: 'Run `fellow doctor` and fix the environment. This is not a code failure.' }],
    }
  }
  const report = join(root, '.fellow', 'test-results.xml')
  mkdirSync(dirname(report), { recursive: true })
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
  const run = await spawnCapture(root, ['bun', 'test', '--reporter=junit', `--reporter-outfile=${report}`, ...parallel, ...(options.extra ?? []), ...(options.files ?? [])], testEnv)
  const cases = existsSync(report) ? parseJunit(readFileSync(report, 'utf8')) : []
  const contracts = readContracts(contractsFile)
  const failedCases = cases.filter((test) => test.status === 'fail')
  // Out of connections, a test fails for want of data, a file that cannot start leaves no test in the report at all, and
  // the reason may only be in the output: nothing in such a run says that the code is wrong.
  const exhausted = run.exitCode !== 0 && (failedCases.some((test) => EXHAUSTED.test(test.message ?? '')) || EXHAUSTED.test(run.stderr))
  const isInfrastructure = (test: TestCase) => exhausted || INFRASTRUCTURE.test(test.message ?? '')
  const infrastructure = exhausted || (failedCases.length > 0 && failedCases.every(isInfrastructure))
  const summary: TestSummary = {
    category: run.exitCode === 0 ? 'pass' : infrastructure ? 'infrastructure' : 'code',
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
      : failedCases.length > 0
        ? failedCases.map((test) => ({
            id: isInfrastructure(test) ? 'FW-ENV-005' : 'FW-TEST-002',
            severity: 'error' as const,
            rule: isInfrastructure(test) ? 'infrastructure-available' : 'tests-pass',
            file: test.file,
            line: test.line || undefined,
            message: `Test failed: ${fullName(test)}${test.message ? ` — ${test.message.split('\n')[0]}` : ''}`,
            suggestion: exhausted ? EXHAUSTED_ADVICE : isInfrastructure(test) ? 'A service became unavailable during the run. Check it with `fellow doctor`, then rerun.' : `Run \`bun test ${test.file}\` to see the failure.`,
          }))
        : exhausted
          ? [{ id: 'FW-ENV-005', severity: 'error', rule: 'infrastructure-available', message: 'PostgreSQL ran out of connections during the test run.', suggestion: EXHAUSTED_ADVICE }]
          : [{ id: 'FW-TEST-002', severity: 'error', rule: 'tests-pass', message: `Test run failed with exit code ${run.exitCode}.`, suggestion: 'Run `bun test` to see the output.' }]
  return { summary, diagnostics }
}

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
    else if (/\.(ts|tsx|vue|sql|json)$/.test(file) && !file.startsWith('docs/') && file !== 'src/fellow.gen.ts') all = true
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
