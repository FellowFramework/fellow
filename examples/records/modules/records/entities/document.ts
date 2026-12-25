import { defineEntity, z } from '@fellowframework/core/contracts'

/** The id of a document has a type of its own: the id of anything else does not compile in its place. */
export const documentId = z.uuid().brand<'records.document'>()

/** Shape exposed by the module. `tenant_id` is deliberately absent: it never leaves the server. */
export const documentSchema = z.object({
  id: documentId,
  title: z.string().min(1).max(255),
  summary: z.string().nullable(),
  status: z.string().min(1).max(255),
  created_at: z.date(),
  updated_at: z.date(),
})

/** Fields accepted when creating a document. */
export const documentInputSchema = z.object({
  title: z.string().trim().min(1).max(255),
  summary: z.string().nullable().optional(),
  status: z.string().trim().min(1).max(255),
})

export type DocumentId = z.infer<typeof documentId>
export type Document = z.infer<typeof documentSchema>
export type DocumentInput = z.infer<typeof documentInputSchema>

export default defineEntity({ name: 'records.document', table: 'records_documents', schema: documentSchema, search: ['title', 'summary'] })
