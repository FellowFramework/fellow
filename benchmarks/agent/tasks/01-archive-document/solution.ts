import { plan, type SolverContext } from '../../solver'

export default async function solve(ctx: SolverContext, request: string) {
  const id = await plan(ctx, request, {
    requirements: [
      { id: 'R1', text: 'POST /api/records/documents/:id/archive sets status to archived and returns the document.' },
      { id: 'R2', text: 'Archiving an archived document answers 409 records.document.already_archived.' },
      { id: 'R3', text: 'Unknown or other-tenant documents answer 404; the permission records.document.archive is required.' },
    ],
    ambiguities: [],
    scope: {
      items: [
        { kind: 'route', id: 'records.document.archive', change: 'add' },
        { kind: 'permission', id: 'records.document.archive', change: 'add' },
        { kind: 'service', id: 'records.archiveDocument', change: 'add' },
      ],
      files: [],
    },
    steps: [{ description: 'Generate the route', command: 'fellow make:route records.document.archive --method POST --path /api/records/documents/:id/archive' }, { description: 'Service archiveDocument with conflict check' }],
    risks: [],
    acceptance: [
      { id: 'A1', criterion: 'Archiving returns the archived document', requirements: ['R1'], verifiedBy: ['archives the document'] },
      { id: 'A2', criterion: 'Second archive is a conflict', requirements: ['R2'], verifiedBy: ['already archived'] },
      { id: 'A3', criterion: 'Tenant isolation and permission', requirements: ['R3'], verifiedBy: ['other tenants', 'rejects anonymous and unauthorized callers'] },
    ],
  })
  await ctx.fellow('make:route', 'records.document.archive', '--method', 'POST', '--path', '/api/records/documents/:id/archive')
  ctx.edit(
    'modules/records/services/documents.ts',
    'export async function getDocument',
    `export async function archiveDocument(id: DocumentId): Promise<Document> {
  const document = await getDocument(id)
  if (document.status === 'archived') throw errors.conflict('records.document.already_archived', 'Document is already archived.')
  const [row] = await sql<Document>\`
    update records_documents set status = 'archived', updated_at = now()
    where tenant_id = \${useTenant()} and id = \${id}
    returning *\`
  return row!
}

export async function getDocument`,
  )
  ctx.write(
    'modules/records/routes/document.archive.ts',
    `import { defineRoute, z } from '@fellowframework/core'
import { documentId, documentSchema } from '../entities/document'
import { archiveDocument } from '../services/documents'

export default defineRoute({
  id: 'records.document.archive',
  method: 'POST',
  path: '/api/records/documents/:id/archive',
  summary: 'Archive a document',
  input: { params: z.object({ id: documentId }), body: z.object({}).optional() },
  output: documentSchema,
  access: { permission: 'records.document.archive' },
  tenant: 'required',
  errors: ['records.document.not_found', 'records.document.already_archived'],
  handler: ({ input }) => archiveDocument(input.params.id),
})
`,
  )
  ctx.write(
    'modules/records/tests/document.archive.test.ts',
    `import { afterAll, beforeAll, expect, test } from 'bun:test'
import { createTestApp, testIdentity, type TestApp } from '@fellowframework/core/testing'

let app: TestApp
beforeAll(async () => {
  app = await createTestApp({ migrate: true })
})
afterAll(() => app.close())

const permissions = ['records.document.create', 'records.document.read', 'records.document.archive']
const create = async (identity: ReturnType<typeof testIdentity>) => (await app.call('records.documents.create', { identity, body: { title: 'Memo', status: 'open' } })).body

test('records.document.archive archives the document', async () => {
  const ana = testIdentity({ permissions })
  const document = await create(ana)
  const response = await app.call('records.document.archive', { identity: ana, params: { id: document.id } })
  expect(response.status).toBe(200)
  expect(response.body.status).toBe('archived')
})

test('records.document.archive refuses a document already archived', async () => {
  const ana = testIdentity({ permissions })
  const document = await create(ana)
  await app.call('records.document.archive', { identity: ana, params: { id: document.id } })
  const again = await app.call('records.document.archive', { identity: ana, params: { id: document.id } })
  expect(again.status).toBe(409)
  expect(again.body.error.code).toBe('records.document.already_archived')
})

test('records.document.archive hides documents of other tenants', async () => {
  const document = await create(testIdentity({ permissions }))
  expect((await app.call('records.document.archive', { identity: testIdentity({ permissions }), params: { id: document.id } })).status).toBe(404)
})

test('records.document.archive rejects anonymous and unauthorized callers', async () => {
  const ana = testIdentity({ permissions })
  const document = await create(ana)
  expect((await app.call('records.document.archive', { params: { id: document.id } })).status).toBe(401)
  expect((await app.call('records.document.archive', { identity: testIdentity({ tenantId: ana.tenantId }), params: { id: document.id } })).status).toBe(403)
})
`,
  )
  await ctx.fellow('fix')
  await ctx.fellow('check', '--tests')
  await ctx.fellow('task:evidence', id)
}
