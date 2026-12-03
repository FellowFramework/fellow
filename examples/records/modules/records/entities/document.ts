import { defineEntity, z } from '@fellowframework/core/contracts'

/** Shape exposed by the module. `tenant_id` is deliberately absent: it never leaves the server. */
export const documentSchema = z.object({
  id: z.uuid(),
  title: z.string().min(1).max(255),
  summary: z.string().nullable(),
  status: z.string().min(1).max(255),
  created_at: z.date(),
  updated_at: z.date(),
})

/** Fields accepted when creating a document. */
export const documentInputSchema = z.object({
  title: z.string().min(1).max(255),
  summary: z.string().nullable().optional(),
  status: z.string().min(1).max(255),
})

export type Document = z.infer<typeof documentSchema>
export type DocumentInput = z.infer<typeof documentInputSchema>

export default defineEntity({ name: 'records.document', table: 'records_documents', schema: documentSchema })
