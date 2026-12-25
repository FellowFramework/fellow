#!/usr/bin/env bun
/**
 * Agent benchmark (plan, section 18). Each task starts from the same base application, is solved by a
 * solver — the reference solution or a real agent — and is then judged by hidden acceptance tests,
 * the Architecture Validator and the scope of the change. Metrics come from the CLI logs, not from
 * what the solver claims.
 *
 *   bun benchmarks/agent/run.ts --reference
 *   bun benchmarks/agent/run.ts --agent 'claude -p "$(cat {prompt})" --permission-mode acceptEdits' [--task 01]
 *
 * Requires DATABASE_URL (a role without SUPERUSER/BYPASSRLS that may create schemas). Every run uses
 * its own PostgreSQL schema, dropped at the end unless --keep.
 */
import { SQL } from 'bun'
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { diffFiles, hashFiles } from '../../packages/cli/src/agent/snapshot'
import type { SolverContext } from './solver'

const HERE = import.meta.dir
const REPO = resolve(HERE, '../..')
const BIN = join(REPO, 'packages/cli/src/bin.ts')

const { values } = parseArgs({
  args: Bun.argv.slice(2),
  options: { reference: { type: 'boolean' }, agent: { type: 'string' }, task: { type: 'string' }, keep: { type: 'boolean' }, label: { type: 'string' }, out: { type: 'string' } },
})
if (!values.reference && !values.agent) {
  console.error('Usage: run.ts --reference | --agent "<command with {prompt} and {dir}>" [--task <prefix>] [--keep] [--out <dir>] [--label <name>]')
  process.exit(2)
}
const databaseUrl = process.env.DATABASE_URL
if (!databaseUrl) {
  console.error('DATABASE_URL is required.')
  process.exit(3)
}

interface Task {
  id: string
  title: string
  request: string
  allowedPaths: string[]
  acceptance: string
  acceptanceTarget: string
  timeoutSeconds: number
}

const base = JSON.parse(readFileSync(join(HERE, 'tasks/base.json'), 'utf8')) as { setup: string[][] }
const tasks: Task[] = readdirSync(join(HERE, 'tasks'))
  .filter((name) => existsSync(join(HERE, 'tasks', name, 'task.json')))
  .sort()
  .map((name) => JSON.parse(readFileSync(join(HERE, 'tasks', name, 'task.json'), 'utf8')))
  .filter((task: Task) => !values.task || task.id.startsWith(values.task))

async function exec(command: string[], cwd: string, env: Record<string, string> = {}, timeoutMs = 600_000) {
  const child = Bun.spawn(command, { cwd, stdout: 'pipe', stderr: 'pipe', stdin: 'ignore', env: { ...process.env, ...env }, timeout: timeoutMs })
  const [stdout, stderr] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()])
  return { exitCode: await child.exited, stdout, stderr }
}

const runId = new Date().toISOString().replace(/[:.]/g, '-')
// --out puts the applications outside this repository, so an agent does not load the framework's own CLAUDE.md/AGENTS.md.
const runsDir = join(values.out ? resolve(values.out) : join(HERE, '.runs'), runId)
const admin = new SQL(databaseUrl)
const results: Record<string, unknown>[] = []

for (const task of tasks) {
  const dir = join(runsDir, task.id)
  const schema = `bench_${task.id.replace(/[^a-z0-9]/g, '_')}_${Date.now().toString(36)}`
  const url = new URL(databaseUrl)
  url.searchParams.set('options', `-c search_path=${schema}`)
  const appEnv = { DATABASE_URL: url.toString(), FELLOW_SECRET: 'benchmark-secret-with-at-least-32-characters' }
  const fellow = async (args: string[], invoker: string) => {
    const run = await exec(['bun', BIN, ...args, '--json', '--cwd', dir], dir, { ...appEnv, FELLOW_INVOKER: invoker })
    let result: any = null
    try {
      result = JSON.parse(run.stdout)
    } catch {
      result = { ok: false, data: null, diagnostics: [{ id: 'BENCH', message: (run.stderr || run.stdout).slice(-2000) }] }
    }
    return { exitCode: run.exitCode, result }
  }
  console.log(`\n▶ ${task.id} — ${task.title}`)
  await admin.unsafe(`create schema ${schema}`)
  const started = performance.now()
  let solverError: string | null = null
  try {
    // Base application.
    mkdirSync(dirname(dir), { recursive: true })
    const created = await exec(['bun', BIN, 'new', 'bench', '--workspace', '--dir', dir, '--json'], REPO, { FELLOW_INVOKER: 'bench' })
    if (created.exitCode !== 0) throw new Error(`fellow new failed: ${created.stdout}${created.stderr}`)
    // Link the framework packages from this repository, as `bun install` would in a workspace.
    mkdirSync(join(dir, 'node_modules', '@fellowframework'), { recursive: true })
    mkdirSync(join(dir, 'node_modules', '.bin'), { recursive: true })
    for (const name of ['core', 'cli', 'vue']) symlinkSync(join(REPO, 'packages', name), join(dir, 'node_modules', '@fellowframework', name))
    symlinkSync(BIN, join(dir, 'node_modules', '.bin', 'fellow'))
    // Type definitions too (`@types/bun`): with --out the application is outside this repository, so the type checker
    // cannot find them by walking up to its node_modules.
    mkdirSync(join(dir, 'node_modules', '@types'), { recursive: true })
    for (const name of readdirSync(join(REPO, 'node_modules', '@types'))) symlinkSync(join(REPO, 'node_modules', '@types', name), join(dir, 'node_modules', '@types', name))
    writeFileSync(join(dir, '.env'), Object.entries(appEnv).map(([key, value]) => `${key}=${value}`).join('\n'))
    for (const step of base.setup) {
      const result = await fellow(step, 'bench')
      if (result.exitCode !== 0) throw new Error(`setup ${step.join(' ')} failed: ${JSON.stringify(result.result.diagnostics)}`)
    }
    if ((await fellow(['migrate'], 'bench')).exitCode !== 0) throw new Error('base migrate failed')
    await exec(['git', 'init', '-q'], dir)
    await exec(['git', 'add', '-A'], dir)
    await exec(['git', '-c', 'user.name=bench', '-c', 'user.email=bench@localhost', 'commit', '-qm', 'base'], dir)
    rmSync(join(dir, '.fellow', 'logs'), { recursive: true, force: true })
    const baseline = hashFiles(dir)

    // Solve.
    const solveStarted = performance.now()
    if (values.reference) {
      const solve = (await import(join(HERE, 'tasks', task.id, 'solution.ts'))).default as (ctx: SolverContext, request: string) => Promise<void>
      const ctx: SolverContext = {
        dir,
        fellow: (...args) => fellow(args, 'reference'),
        read: (path) => readFileSync(join(dir, path), 'utf8'),
        write: (path, content) => {
          mkdirSync(dirname(join(dir, path)), { recursive: true })
          writeFileSync(join(dir, path), content)
        },
        edit: (path, from, to) => {
          const current = readFileSync(join(dir, path), 'utf8')
          if (!current.includes(from)) throw new Error(`edit: text not found in ${path}: ${from.slice(0, 60)}`)
          writeFileSync(join(dir, path), current.replace(from, to))
        },
      }
      try {
        await solve(ctx, task.request)
      } catch (cause) {
        solverError = (cause as Error).message
      }
    } else {
      const prompt = join(dir, '.fellow', 'bench-prompt.md')
      mkdirSync(dirname(prompt), { recursive: true })
      writeFileSync(prompt, `${task.request}\n\nWork in this Fellow application. Read the instructions at its root first (CLAUDE.md or AGENTS.md). When you finish, the task must be verified: run \`bun fellow check --tests\`, and report with \`bun fellow task:evidence\`.\n`)
      const command = values.agent!.replaceAll('{prompt}', prompt).replaceAll('{dir}', dir)
      const run = await exec(['bash', '-c', command], dir, { ...appEnv, FELLOW_INVOKER: 'agent' }, task.timeoutSeconds * 1000)
      writeFileSync(join(dir, '.fellow', 'bench-agent.log'), `${run.stdout}\n--- stderr ---\n${run.stderr}`)
      if (run.exitCode !== 0) solverError = `agent exited with ${run.exitCode}`
    }
    const solveSeconds = (performance.now() - solveStarted) / 1000

    // Judge.
    const changes = diffFiles(baseline, hashFiles(dir))
    const changed = [...changes.created, ...changes.modified, ...changes.deleted]
    const outOfScope = changed.filter((path) => !task.allowedPaths.some((allowed) => path === allowed || path.startsWith(allowed)))
    const log = existsSync(join(dir, '.fellow/logs/cli.jsonl'))
      ? readFileSync(join(dir, '.fellow/logs/cli.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line) as { command: string; flags: string[]; exitCode: number; invoker: string })
      : []
    const solverCalls = log.filter((entry) => entry.invoker !== 'bench')
    const verifying = solverCalls.filter((entry) => entry.command === 'check' || entry.command === 'test')
    const firstTestRun = verifying.find((entry) => entry.command === 'test' || entry.flags.includes('--tests'))
    const correctionCycles = verifying.filter((entry) => entry.exitCode !== 0).length
    const check = await fellow(['check'], 'bench')
    const architectureErrors = (check.result.diagnostics ?? []).filter((d: { severity: string; id: string }) => d.severity === 'error' && !d.id.startsWith('TS')).length
    const typeErrors = (check.result.diagnostics ?? []).filter((d: { id: string }) => d.id.startsWith('TS')).length
    const ownTests = await fellow(['test'], 'bench')
    cpSync(join(HERE, 'tasks', task.id, task.acceptance), join(dir, task.acceptanceTarget))
    const hidden = await fellow(['test', task.acceptanceTarget, '--cases'], 'bench')
    rmSync(join(dir, task.acceptanceTarget))
    const tasksDir = join(dir, '.fellow', 'tasks')
    const evidenceTask = existsSync(tasksDir) ? readdirSync(tasksDir).sort().pop() : undefined
    const evidence = evidenceTask ? await fellow(['task:evidence', evidenceTask], 'bench') : null
    const hiddenPassed = (hidden.result.data?.tests ?? 0) - (hidden.result.data?.failures ?? 0)
    const result = {
      task: task.id,
      solver: values.reference ? 'reference' : 'agent',
      solverError,
      success: hidden.exitCode === 0 && architectureErrors === 0 && typeErrors === 0 && !solverError,
      solveSeconds: Math.round(solveSeconds),
      totalSeconds: Math.round((performance.now() - started) / 1000),
      acceptance: { passed: hiddenPassed, total: hidden.result.data?.tests ?? 0, failed: hidden.result.data?.failed ?? [] },
      ownTests: { passed: (ownTests.result.data?.tests ?? 0) - (ownTests.result.data?.failures ?? 0), total: ownTests.result.data?.tests ?? 0 },
      architectureErrors,
      typeErrors,
      toolCalls: solverCalls.length,
      correctionCycles,
      firstPassTests: firstTestRun ? firstTestRun.exitCode === 0 : null,
      filesChanged: changed.length,
      outOfScope,
      evidence: evidence ? { task: evidenceTask, status: evidence.result.data?.status, reasons: evidence.result.data?.reasons } : null,
      tokens: existsSync(join(dir, '.fellow/bench-usage.json')) ? JSON.parse(readFileSync(join(dir, '.fellow/bench-usage.json'), 'utf8')) : null,
    }
    results.push(result)
    console.log(`  ${result.success ? '✅' : '❌'} acceptance ${hiddenPassed}/${result.acceptance.total} · architecture errors ${architectureErrors} · type errors ${typeErrors} · tool calls ${result.toolCalls} · correction cycles ${correctionCycles} · out of scope ${outOfScope.length} · evidence ${result.evidence?.status ?? 'none'}${solverError ? `\n  solver error: ${solverError}` : ''}`)
  } catch (cause) {
    results.push({ task: task.id, success: false, harnessError: (cause as Error).message })
    console.log(`  ⚠️ harness error: ${(cause as Error).message}`)
  } finally {
    if (!values.keep) {
      await admin.unsafe(`drop schema if exists ${schema} cascade`)
      rmSync(dir, { recursive: true, force: true })
    }
  }
}
await admin.close()

const succeeded = results.filter((result) => result.success).length
const summary = {
  run: runId,
  label: values.label ?? (values.reference ? 'reference' : 'agent'),
  solver: values.reference ? 'reference' : values.agent,
  tasks: results.length,
  succeeded,
  completionRate: results.length ? succeeded / results.length : 0,
  results,
}
mkdirSync(join(HERE, 'results'), { recursive: true })
const file = join(HERE, 'results', `${runId}-${summary.label}.json`)
writeFileSync(file, `${JSON.stringify(summary, null, 2)}\n`)
console.log(`\n${succeeded}/${results.length} tasks succeeded. Results: ${file.slice(REPO.length + 1)}`)
if (!values.keep) rmSync(runsDir, { recursive: true, force: true })
process.exit(succeeded === results.length ? 0 : 1)
