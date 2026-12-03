/**
 * Distribution profiles benchmark: production (`bun .output/server/index.mjs`, JIT) versus compiled
 * (`fellow build --profile compiled`, single executable). Uses the reference application (examples/records)
 * and real routes through the whole pipeline: authentication, tenant, module activation, RLS-scoped SQL.
 *
 *   DATABASE_URL=postgres://... bun benchmarks/profiles/run.ts [--seconds 5] [--concurrency 32]
 *
 * The compiled executable runs from a copy outside the project, to prove it needs nothing but its directory.
 */
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseArgs } from 'node:util'

const { values } = parseArgs({ options: { seconds: { type: 'string', default: '5' }, concurrency: { type: 'string', default: '32' }, runs: { type: 'string', default: '5' } } })
const app = join(import.meta.dir, '../../examples/records')
const fellow = (...args: string[]) => Bun.spawnSync(['bun', join(import.meta.dir, '../../packages/cli/src/bin.ts'), ...args, '--json', '--cwd', app], { env: { ...process.env, FELLOW_NO_LOG: '1' } })
const json = (result: ReturnType<typeof fellow>) => JSON.parse(result.stdout.toString()) as { exitCode: number; data: any }

if (!process.env.DATABASE_URL) throw new Error('Set DATABASE_URL.')
// Both servers get the same environment: the application's .env plus the current one (the copy has no .env).
const env: Record<string, string> = { ...(process.env as Record<string, string>), FELLOW_LOG_LEVEL: 'error' }
for (const line of (await Bun.file(join(app, '.env')).text().catch(() => '')).split('\n')) {
  const match = /^([A-Z_][A-Z0-9_]*)=(.*)$/.exec(line.trim())
  if (match && !(match[1]! in process.env)) env[match[1]!] = match[2]!.replace(/^(['"])(.*)\1$/, '$2')
}
const built = json(fellow('build', '--profile', 'compiled'))
if (built.exitCode !== 0) throw new Error('compiled build failed')
const portable = mkdtempSync(join(tmpdir(), 'fellow-compiled-'))
cpSync(join(app, '.output/compiled'), portable, { recursive: true })
const executable = join(portable, built.data.executable.split('/').pop())

// A tenant with the module active, a token, and one document to read.
const slug = `bench-${Date.now()}`
const tenant = json(fellow('tenant:create', slug, '--name', 'Benchmark')).data.id as string
fellow('module:activate', 'records', '--tenant', slug)
const token = json(fellow('token', '--tenant', tenant, '--permission', 'records.document.create,records.document.read')).data.token as string

async function waitHealthy(port: number, started: number): Promise<number> {
  for (;;) {
    try {
      if ((await fetch(`http://127.0.0.1:${port}/__fellow/health`)).ok) return performance.now() - started
    } catch {}
    await Bun.sleep(5)
    if (performance.now() - started > 20_000) throw new Error('server did not start')
  }
}

const rss = (pid: number) => Number(/VmRSS:\s+(\d+)/.exec(Bun.spawnSync(['cat', `/proc/${pid}/status`]).stdout.toString())?.[1] ?? 0) / 1024

async function load(url: string, seconds: number, concurrency: number): Promise<{ rps: number; p50: number; p99: number; errors: number }> {
  const latencies: number[] = []
  let errors = 0
  const end = performance.now() + seconds * 1000
  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      while (performance.now() < end) {
        const started = performance.now()
        const response = await fetch(url, { headers: { authorization: `Bearer ${token}` } }).catch(() => null)
        if (!response?.ok) errors++
        await response?.arrayBuffer()
        latencies.push(performance.now() - started)
      }
    }),
  )
  latencies.sort((a, b) => a - b)
  return { rps: Math.round(latencies.length / seconds), p50: +latencies[Math.floor(latencies.length * 0.5)]!.toFixed(2), p99: +latencies[Math.floor(latencies.length * 0.99)]!.toFixed(2), errors }
}

const profiles = {
  production: { cmd: ['bun', join(app, '.output/server/index.mjs')], cwd: app },
  compiled: { cmd: [executable], cwd: portable },
}
const results: Record<string, unknown> = {}
let port = 3940
for (const [name, profile] of Object.entries(profiles)) {
  const startups: number[] = []
  for (let run = 0; run < Number(values.runs); run++) {
    const current = port++
    const started = performance.now()
    const child = Bun.spawn(profile.cmd, { cwd: profile.cwd, env: { ...env, PORT: String(current) }, stdout: 'ignore', stderr: 'ignore' })
    startups.push(await waitHealthy(current, started))
    child.kill()
    await child.exited
  }
  const current = port++
  const child = Bun.spawn(profile.cmd, { cwd: profile.cwd, env: { ...env, PORT: String(current) }, stdout: 'ignore', stderr: 'ignore' })
  await waitHealthy(current, performance.now())
  const created = await fetch(`http://127.0.0.1:${current}/api/records/documents`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ title: 'Benchmark', status: 'registered' }) })
  const asset = (await (await fetch(`http://127.0.0.1:${current}/login`)).text()).match(/\/assets\/[\w.-]+\.js/)?.[0]
  const assetStatus = asset ? (await fetch(`http://127.0.0.1:${current}${asset}`)).status : null
  await Bun.sleep(500)
  const idle = rss(child.pid)
  const health = await load(`http://127.0.0.1:${current}/__fellow/health`, Number(values.seconds), Number(values.concurrency))
  const list = await load(`http://127.0.0.1:${current}/api/records/documents?limit=20`, Number(values.seconds), Number(values.concurrency))
  const peak = rss(child.pid)
  child.kill()
  await child.exited
  startups.sort((a, b) => a - b)
  results[name] = {
    startupMs: { median: +startups[Math.floor(startups.length / 2)]!.toFixed(1), min: +startups[0]!.toFixed(1) },
    rssMb: { idle: +idle.toFixed(1), afterLoad: +peak.toFixed(1) },
    createStatus: created.status,
    assetStatus,
    health,
    documentsList: list,
  }
}
const report = {
  at: new Date().toISOString(),
  bun: Bun.version,
  platform: `${process.platform}-${process.arch}`,
  cpus: navigator.hardwareConcurrency,
  seconds: Number(values.seconds),
  concurrency: Number(values.concurrency),
  executableMb: +(built.data.bytes / 1024 / 1024).toFixed(1),
  results,
}
mkdirSync(join(import.meta.dir, 'results'), { recursive: true })
const file = join(import.meta.dir, 'results', `${report.at.replace(/[:.]/g, '-')}.json`)
writeFileSync(file, `${JSON.stringify(report, null, 2)}\n`)
rmSync(portable, { recursive: true, force: true })
console.log(JSON.stringify(report, null, 2))
console.log(`\nResults: ${file}`)
