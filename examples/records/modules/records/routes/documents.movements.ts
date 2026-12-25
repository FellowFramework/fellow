import { defineRoute, z } from '@fellowframework/core'
import { documentId } from '../entities/document'
import { getDocument } from '../services/documents'
import { listMovements } from '../services/routing'

export default defineRoute({
  id: 'records.documents.movements',
  method: 'GET',
  path: '/api/records/documents/:id/movements',
  summary: 'Routing history of a document',
  input: { params: z.object({ id: documentId }) },
  output: z.object({
    items: z.array(z.object({ id: z.string(), from_status: z.string().nullable(), to_status: z.string(), note: z.string().nullable(), actor: z.string().nullable(), created_at: z.date() })),
  }),
  access: { permission: 'records.document.read' },
  tenant: 'required',
  errors: ['records.document.not_found'],
  async handler({ input }) {
    await getDocument(input.params.id)
    return { items: await listMovements(input.params.id) }
  },
})
