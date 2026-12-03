import { plan, type SolverContext } from '../../solver'

export default async function solve(ctx: SolverContext, request: string) {
  const id = await plan(ctx, request, {
    requirements: [
      { id: 'R1', text: 'records.documents.list accepts an optional status filter.' },
      { id: 'R2', text: 'Without status, every document of the tenant is listed; limit and offset still apply.' },
    ],
    ambiguities: [],
    scope: { items: [{ kind: 'route', id: 'records.documents.list', change: 'modify' }, { kind: 'service', id: 'records.listDocuments', change: 'modify' }], files: [] },
    steps: [{ description: 'Add status to the query schema and the service' }],
    risks: [],
    acceptance: [
      { id: 'A1', criterion: 'Filtered and paginated list', requirements: ['R1', 'R2'], verifiedBy: ['filters by status'] },
    ],
  })
  ctx.edit('modules/records/routes/documents.list.ts', '      offset: z.coerce.number().int().min(0).default(0),\n', '      offset: z.coerce.number().int().min(0).default(0),\n      status: z.string().min(1).max(255).optional(),\n')
  ctx.edit('modules/records/services/documents.ts', 'export async function listDocuments(options: { limit: number; offset: number }): Promise<Document[]> {', 'export async function listDocuments(options: { limit: number; offset: number; status?: string }): Promise<Document[]> {')
  ctx.edit('modules/records/services/documents.ts', '    where tenant_id = ${useTenant()}\n    order by', '    where tenant_id = ${useTenant()} and (${options.status ?? null}::text is null or status = ${options.status ?? null})\n    order by')
  ctx.write(
    'modules/records/tests/documents.filter.test.ts',
    `import { afterAll, beforeAll, expect, test } from 'bun:test'
import { createTestApp, testIdentity, type TestApp } from '@fellowframework/core/testing'

let app: TestApp
beforeAll(async () => {
  app = await createTestApp({ migrate: true })
})
afterAll(() => app.close())

test('records.documents.list filters by status', async () => {
  const ana = testIdentity({ permissions: ['records.document.create', 'records.document.read'] })
  for (const status of ['open', 'closed', 'open']) await app.call('records.documents.create', { identity: ana, body: { title: status, status } })
  const response = await app.call('records.documents.list', { identity: ana, query: { status: 'open', limit: 1 } })
  expect(response.body.items).toHaveLength(1)
  expect((await app.call('records.documents.list', { identity: ana, query: { status: 'open' } })).body.items).toHaveLength(2)
  expect((await app.call('records.documents.list', { identity: ana })).body.items).toHaveLength(3)
})
`,
  )
  await ctx.fellow('fix')
  await ctx.fellow('check', '--tests')
  await ctx.fellow('task:evidence', id)
}
