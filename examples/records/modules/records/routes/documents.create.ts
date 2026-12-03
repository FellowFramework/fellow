import { defineRoute } from '@fellowframework/core'
import { documentInputSchema, documentSchema } from '../entities/document'
import { createDocument } from '../services/documents'

export default defineRoute({
  id: 'records.documents.create',
  method: 'POST',
  path: '/api/records/documents',
  summary: 'Create a document',
  input: { body: documentInputSchema },
  output: documentSchema,
  status: 201,
  access: { permission: 'records.document.create' },
  tenant: 'required',
  handler: ({ input }) => createDocument(input.body),
})
