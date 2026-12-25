import { defineRoute, z } from '@fellowframework/core'
import { documentId, documentSchema } from '../entities/document'
import { getDocument } from '../services/documents'

export default defineRoute({
  id: 'records.documents.get',
  method: 'GET',
  path: '/api/records/documents/:id',
  summary: 'Get a document',
  input: { params: z.object({ id: documentId }) },
  output: documentSchema,
  access: { permission: 'records.document.read' },
  tenant: 'required',
  errors: ['records.document.not_found'],
  handler: ({ input }) => getDocument(input.params.id),
})
