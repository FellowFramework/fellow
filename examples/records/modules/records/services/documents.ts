import { errors, sql, useTenant } from '@fellowframework/core'
import type { Document, DocumentId, DocumentInput } from '../entities/document'

// Every query is scoped twice: explicitly by tenant_id and by row-level security in the database.

export async function createDocument(input: DocumentInput): Promise<Document> {
  const [row] = await sql<Document>`
    insert into records_documents (tenant_id, title, summary, status)
    values (${useTenant()}, ${input.title}, ${input.summary ?? null}, ${input.status})
    returning *`
  return row!
}

export async function listDocuments(options: { limit: number; offset: number }): Promise<Document[]> {
  // The columns by name: `*` would also bring `search_text`, which only the search uses, in every row.
  return sql<Document>`
    select id, title, summary, status, created_at, updated_at from records_documents
    where tenant_id = ${useTenant()}
    order by created_at desc, id
    limit ${options.limit} offset ${options.offset}`
}

export async function getDocument(id: DocumentId): Promise<Document> {
  const [row] = await sql<Document>`
    select * from records_documents
    where tenant_id = ${useTenant()} and id = ${id}`
  if (!row) throw errors.notFound('records.document.not_found', 'Document not found.')
  return row
}
