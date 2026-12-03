import { defineFactory } from '@fellowframework/core'
import document from '../entities/document'

/** Deterministic test data for records.document. Rows are always created in the current tenant. */
export default defineFactory(document, ({ sequence }) => ({
  title: `Title ${sequence}`,
  summary: null as string | null,
  status: `Status ${sequence}`,
}))
