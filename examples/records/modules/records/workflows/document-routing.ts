import { defineWorkflow, z } from '@fellowframework/core'
import { documentId } from '../entities/document'
import { moveDocument } from '../services/routing'

/**
 * Routing of a document: sent for review, then a reviewer decides.
 * Approved documents are archived; a rejection (or no decision within the deadline)
 * returns the document to its previous status through the step compensation.
 */
export default defineWorkflow({
  name: 'records.document.routing',
  version: 1,
  input: z.object({ documentId, requestedBy: z.string().nullable(), note: z.string().nullable().default(null) }),
  async run(ctx, { documentId, requestedBy, note }) {
    const sent = await ctx.step('send-to-review', () => moveDocument(documentId, 'in_review', { actor: requestedBy, note: note ?? 'Sent for review' }), {
      compensate: (previous) => moveDocument(documentId, previous.from, { note: 'Returned: review not approved' }).then(() => undefined),
    })
    const decision = await ctx.waitForSignal<{ approved: boolean; note?: string | null; reviewer: string }>('decision', { timeout: '7d' })
    if (!decision) throw new Error('Review deadline expired')
    if (!decision.approved) throw new Error(`Rejected by ${decision.reviewer}${decision.note ? `: ${decision.note}` : ''}`)
    await ctx.step('archive', () => moveDocument(documentId, 'archived', { actor: decision.reviewer, note: decision.note ?? 'Approved' }))
    return { documentId, previousStatus: sent.from, approvedBy: decision.reviewer }
  },
})
