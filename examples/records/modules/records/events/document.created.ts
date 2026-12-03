import { defineEvent, z } from '@fellow/core'

/** Emitted after a document is created. Bump `version` on any incompatible payload change. */
export const documentCreated = defineEvent({
  name: 'records.document.created',
  version: 1,
  payload: z.object({
    id: z.uuid(),
  }),
})

export default documentCreated
