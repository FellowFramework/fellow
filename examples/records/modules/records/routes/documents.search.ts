import { defineRoute, z } from '@fellowframework/core'
import { documentSchema } from '../entities/document'
import { completeDocuments, searchDocuments } from '../services/documents.search'

export default defineRoute({
  id: 'records.documents.search',
  method: 'GET',
  path: '/api/records/documents/search',
  summary: 'Search documents by title and summary',
  input: {
    query: z.object({
      q: z.string().trim().max(100).default(''),
      match: z.enum(['words', 'start']).default('words').describe('words: every word, anywhere. start: the beginning of the title, to complete what is typed.'),
      limit: z.coerce.number().int().min(1).max(100).default(20),
      offset: z.coerce.number().int().min(0).default(0),
    }),
  },
  output: z.object({ items: z.array(documentSchema) }),
  access: { permission: 'records.document.read' },
  tenant: 'required',
  handler: async ({ input: { query } }) => ({ items: await (query.match === 'start' ? completeDocuments : searchDocuments)(query.q, query) }),
})
