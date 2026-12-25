import { FellowError, defineRoute, signalWorkflow, useIdentity, z } from '@fellowframework/core'
import { documentId } from '../entities/document'
import { routingWorkflowOf } from '../services/routing'

export default defineRoute({
  id: 'records.documents.decide',
  method: 'POST',
  path: '/api/records/documents/:id/decision',
  summary: 'Approve or reject a document under review',
  input: { params: z.object({ id: documentId }), body: z.object({ approved: z.boolean(), note: z.string().max(1000).nullable().optional() }) },
  output: z.object({ delivered: z.boolean() }),
  status: 202,
  access: { permission: 'records.document.decide' },
  tenant: 'required',
  audit: true,
  errors: ['records.document.not_found', 'records.document.not_in_review', 'workflow.finished'],
  async handler({ input }) {
    const workflowId = await routingWorkflowOf(input.params.id)
    if (!workflowId) throw new FellowError('records.document.not_in_review', 'The document was not sent for review.', { status: 409 })
    return signalWorkflow(workflowId, 'decision', { approved: input.body.approved, note: input.body.note ?? null, reviewer: useIdentity().subject })
  },
})
