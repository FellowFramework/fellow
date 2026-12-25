/**
 * Measures the delivery profiles (`aot`, the default, `production` and `compiled`) and `fellow dev` on the reference
 * application, through real routes: authentication, tenant, module activation and SQL under row-level security.
 *
 *   DATABASE_URL=postgres://... bun benchmarks/profiles/run.ts [--profiles aot,production] [--rounds 5]
 *
 * With `--against <checkout>` it compares two versions of the framework, one round of each in turn. `better` and `worse`
 * are differences that chance alone would give in less than 1% of the comparisons, which takes at least five rounds;
 * `unclear` is larger than the noise between two rounds of the same version, but not that certain. An unclear loss is
 * not a pass: run more rounds until it is `worse` or `same`.
 *
 *   git worktree add ../fellow-before <tag> && (cd ../fellow-before && bun install && cd packages/ask && bun run build)
 *   DATABASE_URL=... bun benchmarks/profiles/run.ts --against ../fellow-before --server-cpus 0-3 --load-cpus 4-11
 *
 * Each version runs from a copy of its own `examples/records`, and an executable from a copy outside the project, to
 * prove it needs nothing but its directory. Close other programs first: a busy machine shows up as noise.
 */
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'

const { values } = parseArgs({
  options: {
    against: { type: 'string' },
    profiles: { type: 'string', default: 'aot,production,compiled' },
    rounds: { type: 'string', default: '5' },
    seconds: { type: 'string', default: '4' },
    connections: { type: 'string', default: '32' },
    'load-processes': { type: 'string', default: '4' },
    'server-cpus': { type: 'string' },
    'load-cpus': { type: 'string' },
    'no-dev': { type: 'boolean', default: false },
  },
})
const databaseUrl = process.env.DATABASE_URL
if (!databaseUrl) throw new Error('Set DATABASE_URL.')
const env: Record<string, string> = {
  ...(process.env as Record<string, string>),
  FELLOW_SECRET: process.env.FELLOW_SECRET ?? 'benchmark-secret-with-at-least-32-characters',
  FELLOW_LOG_LEVEL: 'error',
  FELLOW_NO_LOG: '1',
}
const DOCUMENTS = 200
const STARTS = 3
const RELOADS = 5

interface Version { name: string; root: string; app: string }
/** Every measure of one version, one value per round. */
type Samples = Record<string, number[]>

const pinned = (cpus: string | undefined, command: string[]) => (cpus ? ['taskset', '-c', cpus, ...command] : command)
const median = (list: number[]) => list.toSorted((a, b) => a - b)[Math.floor(list.length / 2)] ?? Number.NaN
let nextPort = 3940
/** The next port nobody listens on: another program of this computer may hold any of them. */
function freePort(): number {
  for (;;) {
    const port = nextPort++
    try {
      Bun.listen({ hostname: '0.0.0.0', port, socket: { data() {} } }).stop(true)
      return port
    } catch {}
  }
}

function version(root: string): Version {
  const { version: name } = JSON.parse(readFileSync(join(root, 'packages/core/package.json'), 'utf8')) as { version: string }
  // Next to the original, so the links in node_modules still lead to this checkout's packages.
  const app = join(root, 'examples', `.bench-${process.pid}`)
  rmSync(app, { recursive: true, force: true })
  cpSync(join(root, 'examples/records'), app, { recursive: true, verbatimSymlinks: true, filter: (path) => !/\/(?:\.output|\.fellow|\.env)$/.test(path) })
  return { name, root, app }
}

function fellow(target: Version, ...args: string[]): any {
  const child = Bun.spawnSync(['bun', join(target.root, 'packages/cli/src/bin.ts'), ...args, '--json', '--cwd', target.app], { env })
  const result = JSON.parse(child.stdout.toString()) as { exitCode: number; data: unknown; diagnostics: unknown }
  if (result.exitCode !== 0) throw new Error(`${target.name}: fellow ${args.join(' ')} failed: ${JSON.stringify(result.diagnostics)}`)
  return result.data
}

interface Server { process: Bun.Subprocess; log: string }

/** A server whose errors go to a file: when it does not answer, they say why. */
function serve(command: string[], cwd: string, port: number, extra: Record<string, string> = {}): Server {
  const log = join(logs, `${port}.log`)
  return { log, process: Bun.spawn(command, { cwd, env: { ...env, ...extra, PORT: String(port) }, stdout: 'ignore', stderr: Bun.file(log) }) }
}

/** Milliseconds from the signal to the end of the process. */
async function stop(server: Server): Promise<number> {
  const asked = performance.now()
  server.process.kill()
  await server.process.exited
  const took = performance.now() - asked
  // The system goes on freeing what it used, and that would count in whatever is measured next.
  await Bun.sleep(1000)
  return took
}

async function answers(server: Server, url: string, started: number, expected?: string): Promise<number> {
  for (;;) {
    try {
      const response = await fetch(url)
      const body = await response.text()
      if (response.ok && (!expected || body.includes(expected))) return performance.now() - started
    } catch {}
    const ended = server.process.exitCode ?? server.process.signalCode
    if (performance.now() - started > 30_000 || ended !== null) {
      throw new Error(`${url} did not answer${expected ? ` with ${expected}` : ''}${ended === null ? '' : ` (the server ended: ${ended})`}: ${readFileSync(server.log, 'utf8').trim().slice(-600) || 'it wrote no error'}`)
    }
    await Bun.sleep(2)
  }
}

/** Resident memory of a server, which is one process. */
const memoryMb = (pid: number) => Number(/VmRSS:\s+(\d+)/.exec(readFileSync(`/proc/${pid}/status`, 'utf8'))?.[1] ?? 0) / 1024

/** Memory of a process and its children, counting once the pages they share: `fellow dev` may run the application apart. */
function treeMemoryMb(pid: number): number {
  const own = Number(/^Pss:\s+(\d+)/m.exec(readFileSync(`/proc/${pid}/smaps_rollup`, 'utf8'))?.[1] ?? 0) / 1024
  const children = Bun.spawnSync(['pgrep', '-P', String(pid)]).stdout.toString().split('\n').filter(Boolean)
  return children.reduce((sum, child) => sum + treeMemoryMb(Number(child)), own)
}

async function load(url: string, token?: string): Promise<{ perSecond: number; p99: number }> {
  const run = async (seconds: number) => {
    const processes = Number(values['load-processes'])
    const each = Math.ceil(Number(values.connections) / processes)
    const buffers = await Promise.all(
      Array.from({ length: processes }, async () => {
        const child = Bun.spawn(pinned(values['load-cpus'], ['bun', join(import.meta.dir, 'load.ts'), url, String(seconds), String(each), ...(token ? [token] : [])]), { stdout: 'pipe', stderr: 'inherit' })
        return new Float32Array(await new Response(child.stdout).arrayBuffer())
      }),
    )
    return Float32Array.from(buffers.flatMap((buffer) => [...buffer])).sort()
  }
  await run(1)
  const seconds = Number(values.seconds)
  const latencies = await run(seconds)
  if (latencies[0]! < 0) throw new Error(`${url}: ${latencies.filter((value) => value < 0).length} request(s) failed`)
  return { perSecond: latencies.length / seconds, p99: latencies[Math.floor(latencies.length * 0.99)]! }
}

async function measureProfile(target: Version, profile: string, token: string, record: (measure: string, value: number) => void): Promise<void> {
  const building = performance.now()
  const built = fellow(target, 'build', '--profile', profile) as { bytes?: number; executable?: string }
  record('build, ms', performance.now() - building)
  if (built.bytes) record('executable, MB', built.bytes / 1024 / 1024)

  const outside = mkdtempSync(join(tmpdir(), 'fellow-bench-'))
  let command = ['bun', join(target.app, '.output/server/index.mjs')]
  if (profile !== 'production') {
    cpSync(join(target.app, '.output', profile), outside, { recursive: true })
    command = [join(outside, built.executable!.split('/').pop()!)]
  }
  const start = (port: number) => serve(pinned(values['server-cpus'], command), outside, port, { NODE_ENV: 'production' })
  try {
    const starts: number[] = []
    const stops: number[] = []
    for (let run = 0; run < STARTS; run++) {
      const port = freePort()
      const started = performance.now()
      const server = start(port)
      try {
        starts.push(await answers(server, `http://127.0.0.1:${port}/__fellow/health`, started))
      } finally {
        stops.push(await stop(server))
      }
    }
    record('startup, ms', median(starts))
    record('stop, ms', median(stops))

    const port = freePort()
    const server = start(port)
    try {
      const base = `http://127.0.0.1:${port}`
      await answers(server, `${base}/__fellow/health`, performance.now())
      const page = await (await fetch(`${base}/login`)).text()
      const asset = /\/_fellow\/[\w./-]+\.js/.exec(page)?.[0]
      if (!asset) throw new Error('The login page has no script.')
      await Bun.sleep(500)
      record('memory idle, MB', memoryMb(server.process.pid))
      for (const [name, path, auth] of [['health', '/__fellow/health'], ['listing with login and RLS', '/api/records/documents?limit=20', token], ['page', '/login'], ['static file', asset]] as const) {
        const { perSecond, p99 } = await load(`${base}${path}`, auth)
        record(`${name}, req/s`, perSecond)
        record(`${name}, p99 ms`, p99)
      }
      record('memory after load, MB', memoryMb(server.process.pid))
    } finally {
      await stop(server)
    }
  } finally {
    rmSync(outside, { recursive: true, force: true })
  }
}

/** `fellow dev`: from the command to the first page, and from saving a route to the first answer of the new code. */
async function measureDev(target: Version, record: (measure: string, value: number) => void): Promise<void> {
  const file = join(target.app, 'modules/home/routes/bench.get.ts')
  const route = (answer: string) => `import { defineRoute, z } from '@fellowframework/core'\nexport default defineRoute({ id: 'home.bench.get', method: 'GET', path: '/api/home/bench', access: 'public', tenant: 'none', output: z.object({ answer: z.string() }), handler: () => ({ answer: '${answer}' }) })\n`
  writeFileSync(file, route('round-0'))
  const port = freePort()
  const started = performance.now()
  const server = serve(pinned(values['server-cpus'], ['bun', join(target.root, 'packages/cli/src/bin.ts'), 'dev', '--port', String(port), '--cwd', target.app]), target.app, port)
  try {
    record('start, ms', await answers(server, `http://localhost:${port}/login`, started))
    const url = `http://localhost:${port}/api/home/bench`
    await answers(server, url, performance.now(), 'round-0')
    const reloads: number[] = []
    for (let run = 1; run <= RELOADS; run++) {
      await Bun.sleep(300)
      const saved = performance.now()
      writeFileSync(file, route(`round-${run}`))
      reloads.push(await answers(server, url, saved, `round-${run}`))
    }
    record('route reload, ms', median(reloads))
    // Right after a reload the previous code is still waiting for the garbage collector.
    await Bun.sleep(8000)
    record('memory, MB', treeMemoryMb(server.process.pid))
  } finally {
    await stop(server)
    rmSync(file, { force: true })
  }
}

/** A tenant with the module active and documents to list; the other tenants' rows are what row-level security hides. */
async function seed(target: Version): Promise<string> {
  fellow(target, 'migrate')
  let token = ''
  for (const tenant of ['neighbour', 'bench']) {
    const slug = `${tenant}-${Date.now()}`
    const { id } = fellow(target, 'tenant:create', slug, '--name', 'Benchmark') as { id: string }
    fellow(target, 'module:activate', 'records', '--tenant', slug)
    token = (fellow(target, 'token', '--tenant', id, '--expires', '12h', '--permission', 'records.document.create,records.document.read') as { token: string }).token
    fellow(target, 'build', '--profile', 'production')
    const port = freePort()
    const server = serve(['bun', join(target.app, '.output/server/index.mjs')], target.app, port)
    try {
      await answers(server, `http://127.0.0.1:${port}/__fellow/health`, performance.now())
      for (let index = 0; index < DOCUMENTS; index++) {
        const created = await fetch(`http://127.0.0.1:${port}/api/records/documents`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ title: `Document ${index}`, status: 'registered' }) })
        if (created.status !== 201) throw new Error(`Seeding answered ${created.status}: ${await created.text()}`)
      }
    } finally {
      await stop(server)
    }
  }
  return token
}

const HIGHER_IS_BETTER = /req\/s$/
/** Noise: half of the pairs of rounds of the same version differ by more than this, relative to their median. */
function noise(list: number[]): number {
  const pairs = list.flatMap((a, i) => list.slice(i + 1).map((b) => Math.abs(a - b)))
  return pairs.length ? median(pairs) / median(list) : 0
}

/** The probability that rounds of one and the same version are ranked at least this far apart: exact Mann-Whitney test. */
function chance(a: number[], b: number[]): number {
  const wins = a.reduce((sum, x) => sum + b.filter((y) => x > y).length + b.filter((y) => x === y).length / 2, 0)
  // orders[u]: in how many orders of all rounds `a` wins u of its comparisons with `b`.
  let orders = [1]
  for (let i = 1; i <= a.length; i++) {
    const next = Array<number>(orders.length + b.length).fill(0)
    for (let u = 0; u < next.length; u++) next[u] = (orders[u] ?? 0) - (orders[u - b.length - i] ?? 0) + (next[u - i] ?? 0)
    orders = next
  }
  const extreme = Math.min(wins, a.length * b.length - wins)
  const total = orders.reduce((sum, count) => sum + count, 0)
  return Math.min(1, (2 * orders.reduce((sum, count, u) => (u <= extreme ? sum + count : sum), 0)) / total)
}

const logs = mkdtempSync(join(tmpdir(), 'fellow-bench-logs-'))
const versions = [...(values.against ? [version(resolve(values.against))] : []), version(resolve(import.meta.dir, '../..'))]
const samples = new Map<Version, Samples>(versions.map((target) => [target, {}]))
const at = new Date().toISOString()
const directory = join(import.meta.dir, 'results')
const file = join(directory, `${at.replace(/[:.]/g, '-')}.json`)

/** The comparison of what was measured so far. */
function compare() {
  const [before, after] = versions.length === 2 ? [samples.get(versions[0]!)!, samples.get(versions[1]!)!] : [undefined, samples.get(versions[0]!)!]
  return Object.entries(after).map(([measure, list]) => {
    const value = median(list)
    if (!before?.[measure]) return { measure, value, noise: noise(list) }
    const reference = median(before[measure])
    const change = (value - reference) / reference
    const spread = Math.max(noise(list), noise(before[measure]))
    const gain = HIGHER_IS_BETTER.test(measure) ? change : -change
    const certain = chance(list, before[measure]) < 0.01
    // One round says nothing about noise, so there is nothing to compare the difference with.
    const verdict = list.length < 2 ? 'one round' : certain ? (gain > 0 ? 'better' : 'worse') : Math.abs(change) > spread ? `unclear, ${gain > 0 ? 'better' : 'worse'}` : 'same'
    return { measure, before: reference, value, change, noise: spread, verdict }
  })
}

/** Written after every round, so a run that stops halfway keeps what it measured. */
function save(rounds: number) {
  const rows = compare()
  const report = {
    at,
    versions: versions.map((target) => target.name),
    bun: Bun.version,
    platform: `${process.platform}-${process.arch}`,
    cpus: navigator.hardwareConcurrency,
    pinned: { server: values['server-cpus'] ?? null, load: values['load-cpus'] ?? null },
    rounds,
    seconds: Number(values.seconds),
    connections: Number(values.connections),
    documentsPerTenant: DOCUMENTS,
    rows,
    samples: Object.fromEntries(versions.map((target) => [target.name, samples.get(target)])),
  }
  mkdirSync(directory, { recursive: true })
  writeFileSync(file, `${JSON.stringify(report, (_key, value) => (typeof value === 'number' ? Math.round(value * 1000) / 1000 : value), 2)}\n`)
  return rows
}

let rows: ReturnType<typeof compare> = []
let failure: unknown
try {
  const token = await seed(versions[0]!)
  // The other version has tables of its own, and its server writes in them.
  for (const target of versions.slice(1)) fellow(target, 'migrate')
  for (let round = 0; round < Number(values.rounds); round++) {
    // Kept apart until every version went through the round: half a round would favour one of them.
    const measured = new Map<Version, Record<string, number>>()
    // The order changes every round, so a machine that heats up or slows down does not favour one version.
    for (const target of round % 2 ? versions.toReversed() : versions) {
      console.error(`round ${round + 1}/${values.rounds}: ${target.name}`)
      const results: Record<string, number> = {}
      measured.set(target, results)
      const record = (scope: string) => (measure: string, value: number) => void (results[`${scope} · ${measure}`] = value)
      for (const profile of values.profiles.split(',')) await measureProfile(target, profile, token, record(profile))
      if (!values['no-dev']) await measureDev(target, record('dev'))
    }
    for (const [target, all] of measured) for (const [measure, value] of Object.entries(all)) (samples.get(target)![measure] ??= []).push(value)
    rows = save(round + 1)
  }
} catch (cause) {
  failure = cause
} finally {
  for (const target of versions) rmSync(target.app, { recursive: true, force: true })
  rmSync(logs, { recursive: true, force: true })
}

const number = (value: number) => (value >= 1000 ? Math.round(value).toLocaleString('en-US') : value.toFixed(value >= 100 ? 0 : 1))
const percent = (value: number) => `${value > 0 ? '+' : ''}${(value * 100).toFixed(1)}%`
if (rows.length > 0) {
  console.log(versions.length === 2 ? `| Measure | ${versions[0]!.name} | ${versions[1]!.name} | Change | Noise | |\n|---|---|---|---|---|---|` : `| Measure | ${versions[0]!.name} | Noise |\n|---|---|---|`)
  for (const row of rows) {
    console.log(
      row.verdict
        ? `| ${row.measure} | ${number(row.before!)} | ${number(row.value)} | ${percent(row.change!)} | ${percent(row.noise).replace('+', '±')} | ${row.verdict} |`
        : `| ${row.measure} | ${number(row.value)} | ${percent(row.noise).replace('+', '±')} |`,
    )
  }
  console.log(`\nResults: ${file}`)
}
if (failure) {
  console.error(`Stopped before the end: ${failure instanceof Error ? failure.message : String(failure)}`)
  process.exit(1)
}
