import { plan, type SolverContext } from '../../solver'

export default async function solve(ctx: SolverContext, request: string) {
  const id = await plan(ctx, request, {
    requirements: [
      { id: 'R1', text: 'Documents have an optional assignee_id, null by default, added by a new migration.' },
      { id: 'R2', text: 'PATCH /api/records/documents/:id/assignee sets or clears the assignee and returns the document.' },
      { id: 'R3', text: 'Assigning emits records.document.assigned v1 with document_id and assignee_id.' },
      { id: 'R4', text: 'Other tenants get 404; the permission records.document.assign is required.' },
    ],
    ambiguities: [{ question: 'Does clearing the assignee emit the event?', resolution: 'Yes, with assignee_id null: the request says "ao atribuir" and clearing is an assignment to nobody.' }],
    scope: {
      items: [
        { kind: 'migration', id: 'modules/records/migrations/0002_add_document_assignee.sql', change: 'add' },
        { kind: 'entity', id: 'records.document', change: 'modify' },
        { kind: 'route', id: 'records.document.assign', change: 'add' },
        { kind: 'permission', id: 'records.document.assign', change: 'add' },
        { kind: 'event', id: 'records.document.assigned', change: 'add' },
        { kind: 'service', id: 'records.assignDocument', change: 'add' },
      ],
      files: [],
    },
    steps: [{ description: 'Migration adding assignee_id' }, { description: 'Route and event generators', command: 'fellow make:route records.document.assign --method PATCH --path /api/records/documents/:id/assignee' }],
    risks: [{ description: 'Existing clients receive a new field', mitigation: 'Additive, nullable field.' }],
    acceptance: [
      { id: 'A1', criterion: 'New documents have assignee_id null', requirements: ['R1'], verifiedBy: ['starts without assignee'] },
      { id: 'A2', criterion: 'Assign and clear', requirements: ['R2', 'R3'], verifiedBy: ['assigns and emits'] },
      { id: 'A3', criterion: 'Isolation and permission', requirements: ['R4'], verifiedBy: ['other tenants', 'rejects anonymous and unauthorized callers'] },
    ],
  })
  ctx.write('modules/records/migrations/0002_add_document_assignee.sql', 'alter table records_documents add column assignee_id uuid;\n')
  await ctx.fellow('make:route', 'records.document.assign', '--method', 'PATCH', '--path', '/api/records/documents/:id/assignee')
  await ctx.fellow('make:event', 'records.document.assigned')
  ctx.edit('modules/records/events/document.assigned.ts', '    id: z.uuid(),', '    document_id: z.uuid(),\n    assignee_id: z.uuid().nullable(),')
  ctx.edit('modules/records/entities/document.ts', '  status: z.string().min(1).max(255),\n  created_at', '  status: z.string().min(1).max(255),\n  assignee_id: z.uuid().nullable(),\n  created_at')
  ctx.edit('modules/records/services/documents.ts', "import { errors, sql, useTenant } from '@fellowframework/core'", "import { emitEvent, errors, sql, useTenant } from '@fellowframework/core'\nimport documentAssigned from '../events/document.assigned'")
  ctx.edit(
    'modules/records/services/documents.ts',
    'export async function getDocument',
    `export async function assignDocument(id: DocumentId, assigneeId: string | null): Promise<Document> {
  const [row] = await sql<Document>\`
    update records_documents set assignee_id = \${assigneeId}, updated_at = now()
    where tenant_id = \${useTenant()} and id = \${id}
    returning *\`
  if (!row) throw errors.notFound('records.document.not_found', 'Document not found.')
  await emitEvent(documentAssigned, { document_id: id, assignee_id: assigneeId })
  return row
}

export async function getDocument`,
  )
  ctx.write(
    'modules/records/routes/document.assign.ts',
    `import { defineRoute, z } from '@fellowframework/core'
import { documentId, documentSchema } from '../entities/document'
import { assignDocument } from '../services/documents'

export default defineRoute({
  id: 'records.document.assign',
  method: 'PATCH',
  path: '/api/records/documents/:id/assignee',
  summary: 'Assign a document',
  input: { params: z.object({ id: documentId }), body: z.object({ assignee_id: z.uuid().nullable() }) },
  output: documentSchema,
  access: { permission: 'records.document.assign' },
  tenant: 'required',
  errors: ['records.document.not_found'],
  handler: ({ input }) => assignDocument(input.params.id, input.body.assignee_id),
})
`,
  )
  ctx.write(
    'modules/records/tests/document.assign.test.ts',
    `import { afterAll, beforeAll, expect, test } from 'bun:test'
import { onEvent } from '@fellowframework/core'
import { createTestApp, testIdentity, type TestApp } from '@fellowframework/core/testing'
import documentAssigned from '../events/document.assigned'

let app: TestApp
const events: unknown[] = []
beforeAll(async () => {
  app = await createTestApp({ migrate: true })
  onEvent(documentAssigned, (payload) => void events.push(payload))
})
afterAll(() => app.close())

const permissions = ['records.document.create', 'records.document.read', 'records.document.assign']
const create = async (identity: ReturnType<typeof testIdentity>) => (await app.call('records.documents.create', { identity, body: { title: 'Memo', status: 'open' } })).body

test('records.document starts without assignee', async () => {
  expect((await create(testIdentity({ permissions }))).assignee_id).toBeNull()
})

test('records.document.assign assigns and emits the event', async () => {
  const ana = testIdentity({ permissions })
  const document = await create(ana)
  const assignee = crypto.randomUUID()
  const response = await app.call('records.document.assign', { identity: ana, params: { id: document.id }, body: { assignee_id: assignee } })
  expect(response.status).toBe(200)
  expect(response.body.assignee_id).toBe(assignee)
  expect(events).toContainEqual({ document_id: document.id, assignee_id: assignee })
})

test('records.document.assign hides documents of other tenants', async () => {
  const document = await create(testIdentity({ permissions }))
  expect((await app.call('records.document.assign', { identity: testIdentity({ permissions }), params: { id: document.id }, body: { assignee_id: null } })).status).toBe(404)
})

test('records.document.assign rejects anonymous and unauthorized callers', async () => {
  const ana = testIdentity({ permissions })
  const document = await create(ana)
  expect((await app.call('records.document.assign', { params: { id: document.id }, body: { assignee_id: null } })).status).toBe(401)
  expect((await app.call('records.document.assign', { identity: testIdentity({ tenantId: ana.tenantId }), params: { id: document.id }, body: { assignee_id: null } })).status).toBe(403)
})
`,
  )
  await ctx.fellow('migrate')
  await ctx.fellow('fix')
  await ctx.fellow('check', '--tests')
  await ctx.fellow('task:evidence', id)
}
