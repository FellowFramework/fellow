import { defineRoute, startWorkflow, useIdentity, z } from '@fellowframework/core'
import { documentId } from '../entities/document'
import { routingWorkflowOf, setRoutingWorkflow } from '../services/routing'
import routing from '../workflows/document-routing'

export default defineRoute({
  id: 'records.documents.route',
  method: 'POST',
  path: '/api/records/documents/:id/routing',
  summary: 'Send a document for review (starts the routing workflow)',
  input: { params: z.object({ id: documentId }), body: z.object({ note: z.string().max(1000).nullable().optional() }).optional() },
  output: z.object({ workflowId: z.uuid(), started: z.boolean() }),
  status: 202,
  access: { permission: 'records.document.route' },
  tenant: 'required',
  audit: true,
  idempotent: true,
  errors: ['records.document.not_found'],
  async handler({ input }) {
    await routingWorkflowOf(input.params.id)
    const { id, duplicate } = await startWorkflow(routing, { documentId: input.params.id, requestedBy: useIdentity().subject, note: input.body?.note ?? null }, { idempotencyKey: `routing:${input.params.id}` })
    if (!duplicate) await setRoutingWorkflow(input.params.id, id)
    return { workflowId: id, started: !duplicate }
  },
})
