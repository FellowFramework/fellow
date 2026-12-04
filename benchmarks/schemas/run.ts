/**
 * Schema libraries in Fellow (ADR 0018): Zod (runtime parser), Zod compiled (Fellow's default fast path), ArkType and
 * Valibot, all through Standard Schema. Measures what matters to a Fellow app:
 *   - validation alone (valid input; invalid input with the issues built as Fellow's 422 response does),
 *   - a whole route through Fellow's pipeline (`executeRoute`: request, JSON body, validation, handler, output),
 *   - boot: defining 300 contract schemas and validating each once,
 *   - browser bundle (minified + gzip) of one schema, as `useForm` ships it,
 *   - type-check time of 150 schemas (`fellow check` runs tsc on every agent iteration).
 *
 *   bun benchmarks/schemas/run.ts [--quick] [--rounds N]
 *
 * Each library runs in its own process, in interleaved rounds (default 5); each figure is the median across rounds.
 * Results go to benchmarks/schemas/results/<timestamp>.json, with every round kept under `samples`.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const LIBS = ['zod', 'zod-compiled', 'arktype', 'valibot'] as const
type Lib = (typeof LIBS)[number]
const core = join(import.meta.dir, '../../packages/core')
const resolveFromCore = (spec: string) => Bun.resolveSync(spec, core)
const quick = process.argv.includes('--quick')
const roundsFlag = process.argv.indexOf('--rounds')
const rounds = roundsFlag > 0 ? Math.max(1, Number(process.argv[roundsFlag + 1]) || 1) : quick ? 1 : 5

// ---------------------------------------------------------------- schemas (same rules in every library)
async function factory(lib: Lib): Promise<(i: number) => any> {
  if (lib === 'zod' || lib === 'zod-compiled') {
    const { z } = await import(resolveFromCore('zod'))
    return (i) =>
      z.object({
        [`title${i}`]: z.string().min(1).max(200),
        'body': z.string().max(10_000).optional(),
        email: z.email(),
        tenantId: z.uuid(),
        priority: z.number().int().min(1).max(5),
        tags: z.array(z.string().min(1).max(40)).max(10),
        status: z.enum(['draft', 'published', 'archived']),
        author: z.object({ id: z.uuid(), name: z.string().min(1) }),
      })
  }
  if (lib === 'arktype') {
    const { type } = await import(resolveFromCore('arktype'))
    return (i) =>
      type({
        [`title${i}`]: '1 <= string <= 200',
        'body?': 'string <= 10000',
        email: 'string.email',
        tenantId: 'string.uuid',
        priority: '1 <= number.integer <= 5',
        tags: '(1 <= string <= 40)[] <= 10',
        status: "'draft' | 'published' | 'archived'",
        author: { id: 'string.uuid', name: 'string >= 1' },
      })
  }
  const v = await import(resolveFromCore('valibot'))
  return (i) =>
    v.object({
      [`title${i}`]: v.pipe(v.string(), v.minLength(1), v.maxLength(200)),
      body: v.optional(v.pipe(v.string(), v.maxLength(10_000))),
      email: v.pipe(v.string(), v.email()),
      tenantId: v.pipe(v.string(), v.uuid()),
      priority: v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(5)),
      tags: v.pipe(v.array(v.pipe(v.string(), v.minLength(1), v.maxLength(40))), v.maxLength(10)),
      status: v.picklist(['draft', 'published', 'archived']),
      author: v.object({ id: v.pipe(v.string(), v.uuid()), name: v.pipe(v.string(), v.minLength(1)) }),
    })
}

const validInput = (i: number) => ({
  [`title${i}`]: 'Quarterly report',
  body: 'Lorem ipsum '.repeat(20),
  email: 'ana@example.com',
  tenantId: '8b3f2a7e-4c1d-4e5f-9a0b-1c2d3e4f5a6b',
  priority: 3,
  tags: ['finance', 'q3', 'board'],
  status: 'published',
  author: { id: '1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bed', name: 'Ana' },
})
const invalidInput = (i: number) => ({ ...validInput(i), email: 'nope', priority: 9, tags: ['ok', ''], author: { id: 'x', name: '' } })

function opsPerSecond(fn: () => unknown, n: number): number {
  for (let i = 0; i < Math.min(n, 50_000); i++) fn()
  let best = Infinity
  for (let run = 0; run < 5; run++) {
    const started = performance.now()
    for (let i = 0; i < n; i++) fn()
    best = Math.min(best, performance.now() - started)
  }
  return Math.round((n / best) * 1000)
}

// ---------------------------------------------------------------- worker: one library per process
async function worker(lib: Lib) {
  const fellow = await import(join(core, 'src/index.ts'))
  fellow.setZodCompile(lib === 'zod-compiled')
  const make = await factory(lib)
  const result: Record<string, number> = {}

  // Boot first, in a fresh process: define 300 schemas, then the first validation of each.
  let started = performance.now()
  const many = Array.from({ length: 300 }, (_, i) => make(i))
  result.define300Ms = +(performance.now() - started).toFixed(1)
  started = performance.now()
  many.forEach((schema, i) => fellow.validate(schema, validInput(i)))
  result.firstValidate300Ms = +(performance.now() - started).toFixed(1)

  const schema = make(0)
  const valid = validInput(0)
  const invalid = invalidInput(0)
  const check = fellow.validate(schema, valid)
  const failed = fellow.validate(schema, invalid)
  if (!check.ok || failed.ok || failed.issues.length === 0) throw new Error(`${lib}: schema does not behave as expected`)
  result.issues = failed.issues.length
  const n = quick ? 100_000 : 1_000_000
  result.validOps = opsPerSecond(() => fellow.validate(schema, valid), n)
  result.invalidOps = opsPerSecond(() => fellow.validate(schema, invalid), n / 5)

  // A whole route through Fellow's pipeline. Public and tenant-free, so no database is involved.
  const route = fellow.defineRoute({
    id: 'bench.items.create',
    method: 'POST',
    path: '/api/items',
    input: { body: schema },
    output: schema,
    access: 'public',
    tenant: 'none',
    handler: ({ input }: { input: { body: unknown } }) => input.body,
  })
  const body = JSON.stringify(valid)
  const badBody = JSON.stringify(invalid)
  const request = (payload: string) => new Request('http://bench/api/items', { method: 'POST', headers: { 'content-type': 'application/json' }, body: payload })
  const requests = quick ? 5_000 : 30_000
  const timeRoute = async (payload: string, status: number) => {
    for (let i = 0; i < 2_000; i++) await fellow.executeRoute(route.contract, request(payload), { identity: null })
    let best = Infinity
    for (let run = 0; run < 3; run++) {
      started = performance.now()
      for (let i = 0; i < requests; i++) {
        const response = await fellow.executeRoute(route.contract, request(payload), { identity: null })
        if (response.status !== status) throw new Error(`${lib}: route answered ${response.status}`)
      }
      best = Math.min(best, performance.now() - started)
    }
    return Math.round((requests / best) * 1000)
  }
  result.routeValidRps = await timeRoute(body, 200)
  result.routeInvalidRps = await timeRoute(badBody, 422)
  process.stdout.write(JSON.stringify(result))
}

// ---------------------------------------------------------------- bundle and type-check (orchestrator side)
const SOURCES: Record<string, { import: string; schema: (i: number) => string; infer: (i: number) => string }> = {
  zod: {
    import: `import { z } from 'zod'`,
    schema: (i) => `z.object({ title${i}: z.string().min(1).max(200), email: z.email(), tenantId: z.uuid(), priority: z.number().int().min(1).max(5), tags: z.array(z.string()).max(10), status: z.enum(['a', 'b']), author: z.object({ id: z.uuid(), name: z.string() }) })`,
    infer: (i) => `z.infer<typeof s${i}>`,
  },
  arktype: {
    import: `import { type } from 'arktype'`,
    schema: (i) => `type({ title${i}: '1 <= string <= 200', email: 'string.email', tenantId: 'string.uuid', priority: '1 <= number.integer <= 5', tags: 'string[] <= 10', status: "'a' | 'b'", author: { id: 'string.uuid', name: 'string' } })`,
    infer: (i) => `typeof s${i}.infer`,
  },
  valibot: {
    import: `import * as v from 'valibot'`,
    schema: (i) => `v.object({ title${i}: v.pipe(v.string(), v.minLength(1), v.maxLength(200)), email: v.pipe(v.string(), v.email()), tenantId: v.pipe(v.string(), v.uuid()), priority: v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(5)), tags: v.pipe(v.array(v.string()), v.maxLength(10)), status: v.picklist(['a', 'b']), author: v.object({ id: v.pipe(v.string(), v.uuid()), name: v.string() }) })`,
    infer: (i) => `v.InferOutput<typeof s${i}>`,
  },
}

async function bundleBytes(dir: string, name: string): Promise<{ minified: number; gzip: number }> {
  const source = SOURCES[name]!
  const entry = join(dir, `${name}-bundle.ts`)
  writeFileSync(entry, `${source.import}\nexport const s = ${source.schema(0)}\nconsole.log(s)\n`)
  const built = await Bun.build({ entrypoints: [entry], minify: true, target: 'browser', plugins: [coreResolver] })
  if (!built.success) throw new AggregateError(built.logs, `${name}: bundle failed`)
  const text = await built.outputs[0]!.text()
  return { minified: text.length, gzip: Bun.gzipSync(text, { level: 9 }).length }
}

// The scratch files live outside the repository: resolve the libraries from packages/core.
const coreResolver: Bun.BunPlugin = {
  name: 'resolve-from-core',
  setup(build) {
    build.onResolve({ filter: /^(zod|arktype|valibot)(\/.*)?$/ }, (args) => ({ path: resolveFromCore(args.path) }))
  },
}

function typecheckSeconds(dir: string, name: string): { checkSeconds: number; instantiations: number } {
  const source = SOURCES[name]!
  const lines = [source.import]
  for (let i = 0; i < 150; i++) lines.push(`export const s${i} = ${source.schema(i)}\nexport type S${i} = ${source.infer(i)}`)
  const file = join(dir, `${name}-types.ts`)
  writeFileSync(file, lines.join('\n'))
  const tsc = resolveFromCore('typescript/bin/tsc')
  const paths = JSON.stringify({ zod: [resolveFromCore('zod').replace(/\/index\.[cm]?js$/, '')], arktype: [join(core, 'node_modules/arktype')], valibot: [join(core, 'node_modules/valibot')] })
  writeFileSync(join(dir, 'tsconfig.json'), JSON.stringify({ compilerOptions: { strict: true, noEmit: true, skipLibCheck: true, target: 'es2022', module: 'esnext', moduleResolution: 'bundler', baseUrl: core, paths: JSON.parse(paths) }, files: [file] }))
  let best = { checkSeconds: Infinity, instantiations: 0 }
  for (let run = 0; run < 2; run++) {
    const out = Bun.spawnSync([process.execPath, '--bun', tsc, '-p', join(dir, 'tsconfig.json'), '--extendedDiagnostics']).stdout.toString()
    const seconds = Number(/Check time:\s+([\d.]+)s/.exec(out)?.[1])
    const instantiations = Number(/Instantiations:\s+(\d+)/.exec(out)?.[1])
    if (!Number.isFinite(seconds)) throw new Error(`${name}: tsc did not report a check time:\n${out.slice(0, 2000)}`)
    if (seconds < best.checkSeconds) best = { checkSeconds: seconds, instantiations }
  }
  return best
}

// ---------------------------------------------------------------- orchestrator
if (process.argv[2] === '--worker') {
  await worker(process.argv[3] as Lib)
} else {
  // Workers run in interleaved rounds (one process per library per round) and each figure is the median across
  // rounds, so a slow moment of a shared machine does not land on a single library.
  const samples: Record<string, Record<string, number>[]> = Object.fromEntries(LIBS.map((lib) => [lib, []]))
  for (let round = 0; round < rounds; round++) {
    for (const lib of LIBS) {
      const child = Bun.spawnSync([process.execPath, import.meta.path, '--worker', lib, ...(quick ? ['--quick'] : [])], { env: { ...process.env, FELLOW_NO_LOG: '1', FELLOW_LOG_LEVEL: 'error' } })
      if (child.exitCode !== 0) throw new Error(`${lib} worker failed:\n${child.stderr.toString()}`)
      samples[lib]!.push(JSON.parse(child.stdout.toString()))
    }
  }
  const median = (values: number[]) => {
    const sorted = [...values].sort((a, b) => a - b)
    const middle = Math.floor(sorted.length / 2)
    return sorted.length % 2 ? sorted[middle]! : Math.round(((sorted[middle - 1]! + sorted[middle]!) / 2) * 10) / 10
  }
  const results: Record<string, Record<string, number>> = Object.fromEntries(
    LIBS.map((lib) => [lib, Object.fromEntries(Object.keys(samples[lib]![0]!).map((key) => [key, median(samples[lib]!.map((sample) => sample[key]!))]))]),
  )
  const scratch = mkdtempSync(join(tmpdir(), 'fellow-schemas-'))
  try {
    for (const name of ['zod', 'arktype', 'valibot']) {
      const bundle = await bundleBytes(scratch, name)
      const types = typecheckSeconds(scratch, name)
      for (const lib of LIBS.filter((l) => l.startsWith(name))) Object.assign(results[lib]!, { bundleGzip: bundle.gzip, bundleMinified: bundle.minified, ...types })
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
  const versions = Object.fromEntries(['zod', 'arktype', 'valibot'].map((name) => [name, (require(join(core, 'node_modules', name, 'package.json')) as { version: string }).version]))
  const report = { date: new Date().toISOString(), bun: Bun.version, platform: `${process.platform}-${process.arch}`, quick, rounds, versions, results, samples }
  mkdirSync(join(import.meta.dir, 'results'), { recursive: true })
  writeFileSync(join(import.meta.dir, 'results', `${report.date.replace(/[:.]/g, '-')}.json`), `${JSON.stringify(report, null, 2)}\n`)

  const fmt = (n: number) => n.toLocaleString('en-US')
  console.log(`Bun ${Bun.version} · zod ${versions.zod} · arktype ${versions.arktype} · valibot ${versions.valibot}${quick ? ' · quick' : ''} · median of ${rounds} rounds\n`)
  console.log('| | Zod | Zod compiled (Fellow default) | ArkType | Valibot |')
  console.log('|---|---|---|---|---|')
  const row = (label: string, key: string, unit = '') => console.log(`| ${label} | ${LIBS.map((lib) => `${fmt(results[lib]![key]!)}${unit}`).join(' | ')} |`)
  row('Valid input, validations/s', 'validOps')
  row('Invalid input + issues, validations/s', 'invalidOps')
  row('Fellow route, valid body, requests/s', 'routeValidRps')
  row('Fellow route, invalid body (422), requests/s', 'routeInvalidRps')
  row('Define 300 schemas', 'define300Ms', ' ms')
  row('First validation of the 300', 'firstValidate300Ms', ' ms')
  row('Browser bundle, gzip', 'bundleGzip', ' B')
  row('tsc check, 150 schemas', 'checkSeconds', ' s')
  row('tsc instantiations, 150 schemas', 'instantiations')
}
