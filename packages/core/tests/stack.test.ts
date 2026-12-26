import { expect, test } from 'bun:test'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  parseStackAnswers,
  planStack,
  renderInstructionFiles,
  renderStackAdr,
  resolveStackAnswers,
  stackQuestions,
} from '../src/stack'
import { buildIntelligence, detectProjectStack, detectStackFromRoot, loadProject } from '../src/project'

test('interview starts with kind and prunes irrelevant branches for static sites', () => {
  const step1 = planStack()
  expect(step1.status).toBe('needs-input')
  expect(step1.nextQuestions.map((q) => q.id)).toEqual(['kind'])
  expect(step1.blueprint).not.toBeNull()

  const step2 = planStack({ answers: { kind: 'site' } })
  expect(step2.status).toBe('needs-input')
  const ids = step2.nextQuestions.map((q) => q.id)
  expect(ids).toContain('frontend')
  expect(ids).toContain('database')
  expect(ids).not.toContain('tenancy')
  expect(ids).not.toContain('operations')
  expect(ids).not.toContain('storage')

  const final = planStack({
    answers: {
      projectName: 'clinic-docs',
      kind: 'site',
      frontend: 'astro',
      database: 'none',
      ask: true,
      deploy: 'cloudflare-static',
      assistants: ['claude', 'codex'],
    },
  })
  expect(final.status).toBe('ready')
  expect(final.nextQuestions).toEqual([])
  expect(final.blueprint?.template).toBe('astro')
  expect(final.blueprint?.packages.map((p) => p.name)).toContain('@fellowframework/astro')
  expect(final.blueprint?.packages.map((p) => p.name)).toContain('@fellowframework/ask')
  expect(final.blueprint?.env).toEqual([])
  expect(final.blueprint?.deploy.target).toBe('cloudflare-static')
})

test('multi-tenant SaaS defaults PostgreSQL, RLS tenancy, sessions and docker compose', () => {
  const result = planStack({
    answers: {
      projectName: 'clinica',
      kind: 'saas',
      frontend: 'vue',
      storage: 's3',
      notifications: ['smtp', 'database'],
      operations: ['jobs', 'schedules'],
      scale: 'single-instance',
      ask: false,
      deploy: 'bun-server',
      assistants: ['claude', 'codex'],
    },
  })

  expect(result.status).toBe('ready')
  expect(result.diagnostics.filter((d) => d.severity === 'error')).toEqual([])
  const bp = result.blueprint!
  expect(bp.template).toBe('saas')
  expect(bp.answers.database).toBe('postgres')
  expect(bp.answers.tenancy).toBe('multi')
  expect(bp.answers.auth).toBe('sessions')
  expect(bp.answers.docker).toBe(true)
  expect(bp.packages.map((p) => p.name)).toContain('@fellowframework/vue')
  expect(bp.env.map((e) => e.name)).toEqual(expect.arrayContaining(['DATABASE_URL', 'FELLOW_SECRET', 'FELLOW_STORAGE', 'S3_BUCKET', 'SMTP_URL']))
  expect(bp.processes.map((p) => p.name)).toEqual(['web', 'worker'])
  expect(bp.commands.setup).toContain('docker compose up -d --wait')

  const adr = renderStackAdr(bp)
  expect(adr).toContain('# ADR 0001 — Initial stack for clinica')
  expect(adr).toContain('PostgreSQL 19')
  expect(adr).toContain('Vue SSR with hydration is opt-in')
})

test('validates all FW-STACK-001 through FW-STACK-007 diagnostics', () => {
  const d1 = planStack({ answers: { kind: 'saas', tenancy: 'multi', database: 'none', auth: 'none' }, useDefaults: true })
  expect(d1.status).toBe('invalid')
  expect(d1.blueprint).toBeNull()
  expect(d1.diagnostics.map((d) => d.id)).toContain('FW-STACK-001')

  const d2 = planStack({ answers: { kind: 'api', database: 'none', auth: 'sessions', operations: ['jobs'] }, useDefaults: true })
  expect(d2.status).toBe('invalid')
  expect(d2.diagnostics.map((d) => d.id)).toContain('FW-STACK-002')

  const d3 = planStack({ answers: { kind: 'web-app', database: 'postgres', deploy: 'cloudflare-static' }, useDefaults: true })
  expect(d3.status).toBe('invalid')
  expect(d3.diagnostics.map((d) => d.id)).toContain('FW-STACK-003')

  const d4 = planStack({ answers: { kind: 'web-app', scale: 'multi-instance', cache: 'memory', storage: 'local' }, useDefaults: true })
  expect(d4.status).toBe('ready')
  expect(d4.diagnostics.map((d) => d.id)).toEqual(expect.arrayContaining(['FW-STACK-004', 'FW-STACK-005']))

  const d6 = planStack({ answers: { kind: 'web-app', frontend: 'react', database: 'none', auth: 'none' }, useDefaults: true })
  expect(d6.status).toBe('ready')
  expect(d6.blueprint?.template).toBe('web')
  expect(d6.blueprint?.answers.frontend).toBe('react')
  expect(d6.diagnostics.map((d) => d.id)).toContain('FW-STACK-006')
  expect(d6.blueprint?.packages.map((p) => p.name)).toContain('@fellowframework/react')
  expect(d6.blueprint?.packages.map((p) => p.name)).not.toContain('@fellowframework/vue')
  expect(d6.blueprint?.limits.some((l) => l.includes('@fellowframework/react'))).toBe(true)

  const reactSaas = planStack({ answers: { kind: 'saas', frontend: 'react' }, useDefaults: true })
  expect(reactSaas.status).toBe('ready')
  expect(reactSaas.blueprint?.template).toBe('saas')
  expect(reactSaas.blueprint?.answers.frontend).toBe('react')
  expect(reactSaas.blueprint?.packages.map((p) => p.name)).toContain('@fellowframework/react')
  expect(reactSaas.blueprint?.packages.map((p) => p.name)).not.toContain('@fellowframework/vue')

  const reactMod = planStack({ answers: { kind: 'module', frontend: 'react' }, useDefaults: true })
  expect(reactMod.status).toBe('ready')
  expect(reactMod.blueprint?.template).toBe('module')
  expect(reactMod.blueprint?.answers.frontend).toBe('react')
  expect(reactMod.blueprint?.packages.map((p) => p.name)).toContain('@fellowframework/react')
  expect(reactMod.blueprint?.packages.map((p) => p.name)).not.toContain('@fellowframework/vue')

  const d7 = planStack({ answers: { kind: 'web-app', frontend: 'astro', database: 'postgres', deploy: 'bun-server' }, useDefaults: true })
  expect(d7.status).toBe('ready')
  expect(d7.blueprint?.template).toBe('astro')
  expect(d7.diagnostics.map((d) => d.id)).toContain('FW-STACK-007')
})

test('incremental evolution computes package, env, app and command diff from current blueprint', () => {
  const base = planStack({
    answers: {
      projectName: 'orders',
      kind: 'web-app',
      frontend: 'vue',
      database: 'postgres',
      auth: 'sessions',
      storage: 'none',
      cache: 'memory',
      ask: false,
    },
    useDefaults: true,
  }).blueprint!

  const evolved = planStack({
    current: base,
    answers: {
      storage: 's3',
      scale: 'multi-instance',
      cache: 'redis',
      operations: ['jobs', 'realtime'],
      ask: true,
      knowledge: 'docs+contracts',
    },
  })

  expect(evolved.status).toBe('ready')
  expect(evolved.diff).toBeDefined()
  expect(evolved.diff!.packagesToAdd.map((p) => p.name)).toEqual(['@fellowframework/ask'])
  expect(evolved.diff!.envToAdd.map((e) => e.name)).toEqual(
    expect.arrayContaining(['FELLOW_CACHE', 'REDIS_URL', 'FELLOW_BROADCAST', 'FELLOW_STORAGE', 'S3_BUCKET']),
  )
  expect(evolved.diff!.commands).toContain('bun add @fellowframework/ask')
  expect(evolved.diff!.commands).toContain('bun fellow make:job <module>.<name> --dry-run')
  expect(evolved.diff!.commands).toContain('bun fellow make:channel <module>.<resource> --dry-run')
  expect(evolved.diff!.appChanges.some((c) => c.includes('knowledge'))).toBe(true)
})

test('several instances share state through PostgreSQL, and Redis is proposed only without a database', () => {
  const saas = planStack({ answers: { projectName: 'shop', kind: 'saas', scale: 'multi-instance', operations: ['jobs', 'realtime'] }, useDefaults: true })
  expect(saas.blueprint!.answers.cache).toBe('postgres')
  expect(saas.blueprint!.env.find((e) => e.name === 'FELLOW_CACHE')?.example).toBe('postgres')
  expect(saas.blueprint!.env.map((e) => e.name)).not.toContain('REDIS_URL')
  expect(saas.diagnostics.map((d) => d.id)).not.toContain('FW-STACK-004')
  expect(planStack({ answers: { kind: 'api', database: 'none', scale: 'multi-instance' }, useDefaults: true }).blueprint!.answers.cache).toBe('redis')
  const impossible = planStack({ answers: { kind: 'api', database: 'none', cache: 'postgres' }, useDefaults: true })
  expect(impossible.status).toBe('invalid')
  expect(impossible.diagnostics.map((d) => d.id)).toContain('FW-STACK-002')
})

test('parseStackAnswers accepts raw answers and persisted blueprints and rejects invalid enums', () => {
  const ok = parseStackAnswers({ projectName: 'my-api', kind: 'api', database: 'none', notifications: ['smtp', 'smtp'] })
  expect(ok).toEqual({
    ok: true,
    value: { projectName: 'my-api', kind: 'api', database: 'none', notifications: ['smtp'] },
  })

  const bp = planStack({ answers: { projectName: 'shop', kind: 'saas' }, useDefaults: true }).blueprint!
  const fromBp = parseStackAnswers(bp)
  expect(fromBp.ok).toBe(true)
  if (fromBp.ok) expect(fromBp.value.projectName).toBe('shop')

  const bad = parseStackAnswers({ kind: 'mobile', frontend: 'svelte', ask: 'yes' })
  expect(bad.ok).toBe(false)
  if (!bad.ok) expect(bad.issues.length).toBe(3)
})

test('stackQuestions omits database-only auth options when database is none', () => {
  const qs = stackQuestions({ kind: 'api', database: 'none' })
  const authQ = qs.find((q) => q.id === 'auth')
  expect(authQ?.options.map((o) => o.value)).not.toContain('sessions')
  expect(resolveStackAnswers({ kind: 'api', database: 'none' }).auth).toBe('none')
})

test('stack module bundles cleanly for browsers and Cloudflare Workers without server code', async () => {
  const result = await Bun.build({ entrypoints: [join(import.meta.dir, '../src/stack.ts')], target: 'browser' })
  expect(result.success).toBe(true)
  const code = await result.outputs[0]!.text()
  expect(code).not.toContain('getPool')
  expect(code).not.toMatch(/["'](?:node|bun):/)
})

test('server apps default to aot-binary while bun-server and compiled-binary stay available', () => {
  const defaultWeb = planStack({ answers: { projectName: 'portal', kind: 'web-app', frontend: 'vue' }, useDefaults: true })
  expect(defaultWeb.status).toBe('ready')
  expect(defaultWeb.blueprint!.deploy.target).toBe('aot-binary')
  expect(defaultWeb.blueprint!.deploy.buildCommand).toBe('bun fellow build')
  expect(defaultWeb.blueprint!.deploy.startCommand).toBe('./.output/aot/portal')
  expect(defaultWeb.blueprint!.processes[0]!.command).toBe('./.output/aot/portal')
  expect(defaultWeb.blueprint!.deploy.notes.some((n) => n.includes('.output/aot/public/'))).toBe(true)
  expect(defaultWeb.blueprint!.deploy.notes.some((n) => n.includes('fellow work'))).toBe(true)

  const otelApp = planStack({ answers: { projectName: 'obs', kind: 'api', database: 'none', telemetry: 'otel' }, useDefaults: true })
  expect(otelApp.blueprint!.deploy.notes.some((n) => n.includes('OpenTelemetry'))).toBe(true)

  const bunServer = planStack({ answers: { projectName: 'jit', kind: 'api', database: 'none', deploy: 'bun-server' }, useDefaults: true })
  expect(bunServer.blueprint!.deploy.buildCommand).toBe('bun fellow build --profile production')
  expect(bunServer.blueprint!.deploy.startCommand).toBe('bun .output/server/index.mjs')

  const compiled = planStack({ answers: { projectName: 'cross', kind: 'api', database: 'none', deploy: 'compiled-binary' }, useDefaults: true })
  expect(compiled.blueprint!.deploy.buildCommand).toBe('bun fellow build --profile compiled')
  expect(compiled.blueprint!.deploy.startCommand).toBe('./.output/compiled/cross')
})

test('detectProjectStack infers active stack and reports drift against .fellow/stack.json', async () => {
  const root = join(import.meta.dir, `.tmp-stack-detect-${process.pid}`)
  mkdirSync(join(root, 'modules/health/routes'), { recursive: true })
  mkdirSync(join(root, '.fellow'), { recursive: true })
  try {
    writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'pulse-api', dependencies: { '@fellowframework/core': '1.0.0' } }))
    writeFileSync(join(root, 'app.ts'), `import { defineApp } from '@fellowframework/core'\nexport default defineApp({})\n`)
    writeFileSync(
      join(root, 'modules/health/module.ts'),
      `import { defineModule } from '@fellowframework/core'\nexport default defineModule({ id: 'health', name: 'Health', version: '0.1.0', fellow: '>=1.0.0-alpha.0' })\n`,
    )
    writeFileSync(
      join(root, 'modules/health/routes/ping.get.ts'),
      `import { defineRoute, z } from '@fellowframework/core'\nexport default defineRoute({ id: 'health.ping', method: 'GET', path: '/api/ping', access: 'public', tenant: 'none', output: z.object({ ok: z.boolean() }), handler: async () => ({ ok: true }) })\n`,
    )

    const project = await loadProject(root)
    const inferred = detectProjectStack(project)
    expect(inferred.source).toBe('inferred')
    expect(inferred.blueprint.template).toBe('api')
    expect(inferred.observed.database).toBe('none')
    expect(inferred.observed.frontend).toBe('none')

    const intel = buildIntelligence(project)
    expect(intel.stack.blueprint.template).toBe('api')
    expect(intel.stack.blueprint.deploy.target).toBe('aot-binary')

    // Write a blueprint that requests @fellowframework/ask while it is missing from package.json → drift detected.
    const bp = planStack({ answers: { projectName: 'pulse-api', kind: 'api', database: 'none', ask: true }, useDefaults: true }).blueprint!
    writeFileSync(join(root, '.fellow/stack.json'), JSON.stringify(bp, null, 2))
    const withBlueprint = detectStackFromRoot(root, project)
    expect(withBlueprint.source).toBe('blueprint')
    expect(withBlueprint.drift.some((line) => line.includes('@fellowframework/ask'))).toBe(true)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('renderInstructionFiles emits lean, stack-tailored files per selected assistant', () => {
  // Single assistant (Qwen Code): writes lean QWEN.md directly (< 35 lines), no AGENTS.md or CLAUDE.md.
  const qwenBp = planStack({ answers: { projectName: 'studio', kind: 'web-app', frontend: 'react', database: 'none', assistants: ['qwen'] }, useDefaults: true }).blueprint!
  const qwenFiles = renderInstructionFiles(qwenBp)
  expect(qwenFiles.map((f) => f.path)).toEqual(['QWEN.md'])
  expect(qwenFiles[0]!.content).toContain('React 19.3 (Inertia v3')
  expect(qwenFiles[0]!.content).toContain('no database')
  expect(qwenFiles[0]!.content.split('\n').length).toBeLessThan(35)

  // Multiple assistants including Codex: canonical AGENTS.md + @AGENTS.md imports for CLAUDE.md, QWEN.md, GEMINI.md.
  const allBp = planStack({ answers: { projectName: 'clinic', kind: 'saas', assistants: ['claude', 'codex', 'qwen', 'gemini'] }, useDefaults: true }).blueprint!
  const allFiles = renderInstructionFiles(allBp)
  expect(allFiles.map((f) => f.path)).toEqual(['AGENTS.md', 'CLAUDE.md', 'QWEN.md', 'GEMINI.md'])
  expect(allFiles[0]!.content).toContain('PostgreSQL 19')
  expect(allFiles[1]!.content).toBe('@AGENTS.md\n')
  expect(allFiles[2]!.content).toBe('@AGENTS.md\n')
  expect(allFiles[3]!.content).toBe('@AGENTS.md\n')

  // Claude + Gemini (no AGENTS.md): GEMINI.md uses Antigravity's inline syntax `@[Project Instructions](CLAUDE.md)`.
  const claudeGeminiBp = planStack({ answers: { projectName: 'portal', kind: 'api', database: 'none', assistants: ['claude', 'gemini'] }, useDefaults: true }).blueprint!
  const claudeGeminiFiles = renderInstructionFiles(claudeGeminiBp)
  expect(claudeGeminiFiles.map((f) => f.path)).toEqual(['CLAUDE.md', 'GEMINI.md'])
  expect(claudeGeminiFiles[1]!.content).toBe('@[Project Instructions](CLAUDE.md)\n')

  // None selected: emits zero instruction files.
  const noneBp = planStack({ answers: { projectName: 'bare', kind: 'api', database: 'none', assistants: [] }, useDefaults: true }).blueprint!
  expect(renderInstructionFiles(noneBp)).toEqual([])
})

test('what only exists on PostgreSQL implies it, so the map of an application without migrations yet can be drawn', () => {
  const root = join(import.meta.dir, `.tmp-stack-implied-${process.pid}`)
  mkdirSync(root, { recursive: true })
  try {
    writeFileSync(join(root, 'package.json'), '{"name":"implied","type":"module"}')
    for (const settings of [`tenancy: { reserved: ['www'] }`, 'moduleActivation: true', 'cache: postgresStore()']) {
      writeFileSync(join(root, 'app.ts'), `export default defineApp({ ${settings} })\n`)
      expect([settings, detectStackFromRoot(root).blueprint?.answers.database]).toEqual([settings, 'postgres'])
    }
    // A login page alone does not: the application may keep who is there in a cookie of its own.
    writeFileSync(join(root, 'app.ts'), "export default defineApp({ loginPath: '/login' })\n")
    expect(detectStackFromRoot(root).blueprint?.answers).toMatchObject({ database: 'none', auth: 'none' })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
