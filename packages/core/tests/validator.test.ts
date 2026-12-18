import { expect, test } from 'bun:test'
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { analyzeMigration, buildIntelligence, buildOpenApi, generateClientTypes, loadProject, sortModules, validateProject } from '../src/project'

const root = join(import.meta.dir, 'fixtures/broken')

test('reports every architecture violation of the broken fixture with stable ids and locations', async () => {
  const diagnostics = validateProject(await loadProject(root))
  const found = (id: string, file: string) => diagnostics.find((d) => d.id === id && d.file?.endsWith(file))

  expect(found('FW-LOAD-002', 'billing/routes/broken.ts')).toBeDefined()
  expect(found('FW-MOD-003', 'billing/module.ts')).toBeDefined() // incompatible framework range
  expect(found('FW-MOD-004', 'billing/module.ts')?.message).toContain('ghost')
  expect(found('FW-MOD-005', 'billing/module.ts')?.message).toContain('sales')
  expect(found('FW-MOD-006', 'module.ts')?.message).toContain('→')
  expect(found('FW-MOD-007', 'billing/module.ts')).toBeDefined()
  expect(found('FW-ARCH-001', 'billing/services/report.ts')?.line).toBe(2)
  expect(found('FW-ARCH-003', 'billing/services/report.ts')?.line).toBe(4)
  expect(found('FW-ROUTE-001', 'billing/routes/pay.ts')).toBeDefined()
  expect(found('FW-ROUTE-005', 'billing/routes/pay.ts')).toBeDefined()
  expect(found('FW-ROUTE-006', 'billing/routes/pay.ts')).toBeDefined()
  expect(found('FW-ROUTE-008', 'billing/routes/pay.ts')).toBeDefined()
  expect(found('FW-ROUTE-010', 'billing/routes/open.ts')).toBeDefined()
  expect(found('FW-TEST-001', 'billing/routes/pay.ts')?.severity).toBe('warning')
  expect(found('FW-EVENT-001', 'billing/events/paid.ts')).toBeDefined()
  expect(found('FW-EVENT-002', 'billing/events/paid.ts')).toBeDefined()
  expect(found('FW-MIG-002', '0001_create_invoices.sql')?.message).toContain('"invoices"')
  expect(found('FW-MIG-003', '0001_create_invoices.sql')).toBeDefined()
  expect(found('FW-MIG-004', '0001_create_invoices.sql')?.line).toBe(7)
  expect(found('FW-MIG-005', '0001_create_invoices.sql')?.message).toContain('billing_settings')

  for (const diagnostic of diagnostics) {
    expect(diagnostic.id).toMatch(/^FW-[A-Z]+-\d{3}$/)
    expect(diagnostic.suggestion).toBeString()
  }
  // The well-formed table of the other module raises nothing.
  expect(diagnostics.filter((d) => d.file?.includes('sales/migrations'))).toEqual([])
})

test('detects dependency cycles and still produces an order', async () => {
  const { cycles, ordered } = sortModules((await loadProject(root)).modules)
  expect(cycles).toHaveLength(1)
  expect(ordered.map((module) => module.id).sort()).toEqual(['billing', 'sales'])
})

test('intelligence and OpenAPI are derived from the contracts and are deterministic', async () => {
  const project = await loadProject(root)
  const intel = buildIntelligence(project)
  const billing = intel.modules.find((module) => module.id === 'billing')!
  expect(billing.routes.map((route) => route.id)).toEqual(['billing.open', 'payments.pay'])
  expect(billing.routes[1]!.output).toEqual({ type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'], additionalProperties: false })
  expect(billing.tables).toEqual(['invoices', 'billing_settings'])
  expect(JSON.stringify(buildIntelligence(await loadProject(root)))).toBe(JSON.stringify(intel))

  const openapi = buildOpenApi(project, { title: 'fixture', version: '1.0.0' })
  expect(openapi.openapi).toBe('3.2.1')
  expect(openapi.tags).toEqual(expect.arrayContaining([expect.objectContaining({ name: 'billing', kind: 'nav' })]))
  const operation = openapi.paths['/api/billing/invoices/{id}/pay']!.post as Record<string, unknown>
  expect(operation.operationId).toBe('payments.pay')
  expect(operation['x-fellow-permission']).toBe('billing.invoice.pay')
})

test('migration analysis ignores comments and finds destructive statements', () => {
  const analysis = analyzeMigration(`
    /* drop table a; */
    create table if not exists "m_items" (id uuid, tenant_id uuid not null, at timestamptz default now());
    alter table m_items enable row level security;
    alter table m_items force row level security;
    alter table m_items drop column at;
    delete from m_items;
  `)
  expect(analysis.creates).toEqual(['m_items'])
  expect(analysis.tenantTables).toEqual(['m_items'])
  expect(analysis.rlsTables).toEqual(['m_items'])
  expect(analysis.destructive.map((entry) => entry.line)).toEqual([6, 7])
})

test('agent-first code shape rules keep behaviour local and explicit', async () => {
  const diagnostics = validateProject(await loadProject(join(import.meta.dir, 'fixtures/shape'))).filter((d) => d.id.startsWith('FW-CODE-'))
  const at = (id: string) => diagnostics.filter((d) => d.id === id).map((d) => `${d.file!.replace('modules/shop/', '')}:${d.line}`)

  expect(at('FW-CODE-001')).toEqual(['services/large.ts:1'])
  expect(at('FW-CODE-002')).toEqual(['services/orders.ts:4'])
  expect(at('FW-CODE-003')).toEqual(['services/orders.ts:1'])
  expect(at('FW-CODE-004')).toEqual(['index.ts:1']) // public.ts is the boundary and may re-export
  expect(at('FW-CODE-005')).toEqual(['services/orders.ts:11']) // cheapest() adds behaviour, listOrders() only forwards
  // pricing.ts is tested directly; orders.ts and large.ts are reached by nothing.
  expect(at('FW-CODE-006').sort()).toEqual(['services/large.ts:1', 'services/orders.ts:1'])
  expect(diagnostics.find((d) => d.id === 'FW-CODE-002')!.severity).toBe('error')
})

test('discovers .tsx React Inertia pages, generates @fellowframework/react client types and enforces FW-ARCH-004', async () => {
  const dir = join(import.meta.dir, `.tmp-react-val-${process.pid}`)
  try {
    mkdirSync(join(dir, 'modules/home/routes'), { recursive: true })
    mkdirSync(join(dir, 'modules/home/pages'), { recursive: true })
    mkdirSync(join(dir, 'modules/home/tests'), { recursive: true })
    symlinkSync(join(import.meta.dir, '../../../examples/records/node_modules'), join(dir, 'node_modules'), 'dir')
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'react-val', dependencies: { '@fellowframework/core': 'workspace:*', '@fellowframework/react': 'workspace:*' } }))
    writeFileSync(
      join(dir, 'modules/home/module.ts'),
      `import { defineModule } from '@fellowframework/core'\nexport default defineModule({ id: 'home', version: '0.1.0', name: 'Home', description: 'Home module', fellow: '>=1.0.0-alpha.0', dependencies: {}, permissions: {} })\n`,
    )
    writeFileSync(
      join(dir, 'modules/home/routes/welcome.page.ts'),
      `import { definePage, z } from '@fellowframework/core'\nexport default definePage({ id: 'home.welcome.show', path: '/', component: 'home/Welcome', props: z.object({ title: z.string() }), access: 'public', tenant: 'none', handler: () => ({ title: 'Hi' }) })\n`,
    )
    writeFileSync(
      join(dir, 'modules/home/pages/Welcome.tsx'),
      `import { Head } from '@fellowframework/react'\nexport default function Welcome({ title }: { title: string }) { return <><Head title={title} /><h1>{title}</h1></> }\n`,
    )
    writeFileSync(join(dir, 'modules/home/tests/welcome.test.ts'), `// covers home.welcome.show\n`)

    const project = await loadProject(dir)
    expect(project.modules[0]!.components).toEqual(['home/Welcome'])
    expect(project.modules[0]!.componentFiles).toEqual({ 'home/Welcome': 'modules/home/pages/Welcome.tsx' })
    expect(validateProject(project)).toEqual([])
    const gen = generateClientTypes(project)
    expect(gen).toContain("import { createClient } from '@fellowframework/react'")
    expect(gen).toContain("'home/Welcome': () => import('../modules/home/pages/Welcome.tsx')")

    // Importing server-only @fellowframework/core inside a .tsx page triggers FW-ARCH-004.
    writeFileSync(
      join(dir, 'modules/home/pages/Welcome.tsx'),
      `import { getPool } from '@fellowframework/core'\nexport default function Welcome() { return <div>{String(!!getPool)}</div> }\n`,
    )
    const broken = validateProject(await loadProject(dir))
    const arch4 = broken.find((d) => d.id === 'FW-ARCH-004')
    expect(arch4).toBeDefined()
    expect(arch4?.file).toBe('modules/home/pages/Welcome.tsx')
    expect(arch4?.suggestion).toContain('@fellowframework/react')

    // One page with ssr: true and no `ssr` in app.ts renders every page on the server: check says so.
    const pageFile = join(dir, 'modules/home/routes/about.page.ts')
    writeFileSync(join(dir, 'app.ts'), `import { defineApp } from '@fellowframework/core'\nexport default defineApp({})\n`)
    writeFileSync(pageFile, `import { definePage, z } from '@fellowframework/core'\nexport default definePage({ id: 'home.about.show', path: '/about', component: 'home/Welcome', ssr: true, props: z.object({}), access: 'public', tenant: 'none', handler: () => ({}) })\n`)
    writeFileSync(join(dir, 'modules/home/pages/Welcome.tsx'), `export default function Welcome() { return <h1>x</h1> }\n`)
    const ssrWarnings = async () => validateProject(await loadProject(dir)).filter((d) => d.id === 'FW-PAGE-003').map((d) => [d.severity, d.file])
    expect(await ssrWarnings()).toEqual([['warning', 'modules/home/routes/about.page.ts']])
    writeFileSync(join(dir, 'app.ts'), `import { defineApp } from '@fellowframework/core'\nexport default defineApp({ ssr: false })\n`)
    expect(await ssrWarnings()).toEqual([])
    rmSync(pageFile)
    rmSync(join(dir, 'app.ts'))

    // The same through a file of the application: a value import is refused, a type import is not.
    mkdirSync(join(dir, 'modules/home/services'), { recursive: true })
    writeFileSync(join(dir, 'modules/home/schemas.ts'), `import { z } from '@fellowframework/core'\nexport const LIMIT = 10\nexport const input = z.object({ n: z.number() })\nexport type Input = { n: number }\n`)
    writeFileSync(join(dir, 'modules/home/limits.ts'), `export { LIMIT } from './schemas'\n`)
    const page = (imports: string) => writeFileSync(join(dir, 'modules/home/pages/Welcome.tsx'), `import { Head } from '@fellowframework/react'\n${imports}\nexport default function Welcome() { return <Head title="x" /> }\n`)
    const found = async () => validateProject(await loadProject(dir)).filter((d) => d.id === 'FW-ARCH-004')
    page(`import type { Input } from '../schemas'\nimport { type Input as Other } from '../schemas'\nexport type Props = Input | Other`)
    expect(await found()).toEqual([])
    page(`import { LIMIT } from '../limits'\nexport const limit = LIMIT`)
    const indirect = await found()
    expect(indirect.map((d) => [d.file, d.line])).toEqual([['modules/home/pages/Welcome.tsx', 2]])
    expect(indirect[0]!.message).toContain('"../limits", which reaches the server-only "@fellowframework/core" through modules/home/schemas.ts')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('external signed webhook routes omit input.body cleanly and enforce FW-ROUTE-012 when non-public', async () => {
  const dir = join(import.meta.dir, `.tmp-webhook-val-${process.pid}`)
  try {
    mkdirSync(join(dir, 'modules/hooks/routes'), { recursive: true })
    mkdirSync(join(dir, 'modules/hooks/tests'), { recursive: true })
    symlinkSync(join(import.meta.dir, '../../../examples/records/node_modules'), join(dir, 'node_modules'), 'dir')
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'webhook-val', dependencies: { '@fellowframework/core': 'workspace:*' } }))
    writeFileSync(
      join(dir, 'modules/hooks/module.ts'),
      `import { defineModule } from '@fellowframework/core'\nexport default defineModule({ id: 'hooks', version: '0.1.0', name: 'Hooks', description: 'Webhooks', fellow: '>=1.0.0-alpha.0', dependencies: {}, permissions: {} })\n`,
    )
    writeFileSync(
      join(dir, 'modules/hooks/routes/receive.post.ts'),
      `import { defineRoute, z } from '@fellowframework/core'\nexport default defineRoute({ id: 'hooks.receive', method: 'POST', path: '/api/hooks', access: 'public', tenant: 'none', signature: 'external', output: z.object({ ok: z.boolean() }), handler: () => ({ ok: true }) })\n`,
    )
    writeFileSync(join(dir, 'modules/hooks/tests/receive.test.ts'), `// covers hooks.receive\n`)

    expect(validateProject(await loadProject(dir))).toEqual([])

    // External signature on an authenticated or tenant-required route triggers FW-ROUTE-012.
    writeFileSync(
      join(dir, 'modules/hooks/routes/bad.post.ts'),
      `import { defineRoute, z } from '@fellowframework/core'\nexport default defineRoute({ id: 'hooks.bad', method: 'POST', path: '/api/hooks/bad', access: 'authenticated', tenant: 'required', signature: 'external', output: z.object({ ok: z.boolean() }), handler: () => ({ ok: true }) })\n`,
    )
    expect(validateProject(await loadProject(dir)).map((d) => d.id)).toContain('FW-ROUTE-012')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('migration analysis skips function bodies, keeps do blocks, and reads truncate as a statement only', () => {
  const analysis = analyzeMigration(`
create table plenario_itens (id uuid primary key, tenant_id uuid not null);
alter table plenario_itens enable row level security;
alter table plenario_itens force row level security;
create trigger plenario_sem_truncate before truncate on plenario_itens execute function plenario_recusar();
grant select, truncate on plenario_itens to someone;
create or replace function plenario_fechar(p_id uuid) returns void language plpgsql as $fn$
begin
  update plenario_itens set situacao = 'fechada' where id = p_id;
  delete from plenario_itens where id = p_id;
  truncate plenario_itens;
end $fn$;
create function plenario_limpar() returns void language sql begin atomic
  delete from plenario_itens;
end;
do $$
begin
  if true then
    truncate plenario_itens;
  end if;
  update plenario_itens set situacao = 'x';
end $$;
`)
  // The tenant check skips function bodies: only the update of the do block counts.
  // Destructive statements are read everywhere, since a migration can call the function it creates; the trigger and
  // the grant that only name `truncate` are not among them.
  expect(analysis.destructive.map((item) => item.statement.slice(0, 28))).toEqual(['delete from plenario_itens w', 'truncate plenario_itens', 'create function plenario_lim', 'do $$ begin if true then tru'])
  expect(analysis.dmlTargets.map((item) => [item.action, item.table, item.line])).toEqual([['update', 'plenario_itens', 21]])
  expect(analysis.rlsTables).toEqual(['plenario_itens'])
})
