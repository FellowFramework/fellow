import { expect, test } from 'bun:test'
import { join } from 'node:path'
import { analyzeMigration, buildIntelligence, buildOpenApi, loadProject, sortModules, validateProject } from '../src/project'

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
