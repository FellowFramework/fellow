import { defineRoute, z } from '@fellowframework/core'
import { documentSchema } from '../entities/document'
import { listDocuments } from '../services/documents'

export default defineRoute({
  id: 'records.documents.list',
  method: 'GET',
  path: '/api/records/documents',
  summary: 'List documents',
  input: {
    query: z.object({
      limit: z.coerce.number().int().min(1).max(100).default(20),
      offset: z.coerce.number().int().min(0).default(0),
    }),
  },
  output: z.object({ items: z.array(documentSchema) }),
  access: { permission: 'records.document.read' },
  tenant: 'required',
  handler: async ({ input }) => ({ items: await listDocuments(input.query) }),
})
