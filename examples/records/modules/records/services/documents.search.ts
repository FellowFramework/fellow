import { sql, useTenant } from '@fellowframework/core'
import type { Document } from '../entities/document'

// `search_text` holds title and summary without accents or capital letters, up to 600 characters. PostgreSQL keeps it
// (`fellow docs database`, Search). To search by other fields, change `search` in the entity and run make:search again.
// The queries name the columns, so that text is not read with every row. In a list with `select *`, name them too.

/** Documents with every word of `text`, in any order and in any part of it. The most recent come first. */
export async function searchDocuments(text: string, page: { limit: number; offset: number }): Promise<Document[]> {
  // The index has all that the inner query reads, so only the rows of one page come from the table. A filter of yours
  // goes in the inner query, before the limit. `(select fellow_words(...))` runs once, and not for every row.
  return sql<Document>`
    select id, title, summary, status, created_at, updated_at from records_documents
    where tenant_id = ${useTenant()} and id in (
      select id from records_documents
      where tenant_id = ${useTenant()} and search_text like all ((select fellow_words(${text}))::text[])
      order by created_at desc, id
      limit ${page.limit} offset ${page.offset}
    )
    order by created_at desc, id`
}

/** Documents whose title starts with `text`, in alphabetical order: for a field that completes what is typed. */
export async function completeDocuments(text: string, page: { limit: number; offset: number }): Promise<Document[]> {
  return sql<Document>`
    select id, title, summary, status, created_at, updated_at from records_documents
    where tenant_id = ${useTenant()} and search_text >= fellow_fold(${text}) and search_text < fellow_fold(${text}) || chr(1114111)
    order by search_text, id
    limit ${page.limit} offset ${page.offset}`
}
