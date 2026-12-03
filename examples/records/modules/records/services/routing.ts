import { broadcast, errors, sql, transaction, useTenant } from '@fellowframework/core'

export interface Movement {
  id: string
  from_status: string | null
  to_status: string
  note: string | null
  actor: string | null
  created_at: Date
}

/** Changes the status of a document and records the movement, in one transaction; subscribers are told after commit. */
export async function moveDocument(documentId: string, to: string, options: { note?: string | null; actor?: string | null } = {}): Promise<{ from: string }> {
  return transaction(async () => {
    const [current] = await sql<{ status: string }>`
      select status from records_documents where tenant_id = ${useTenant()} and id = ${documentId} for update`
    if (!current) throw errors.notFound('records.document.not_found', 'Document not found.')
    await sql`update records_documents set status = ${to}, updated_at = now() where tenant_id = ${useTenant()} and id = ${documentId}`
    await sql`
      insert into records_movements (tenant_id, document_id, from_status, to_status, note, actor)
      values (${useTenant()}, ${documentId}, ${current.status}, ${to}, ${options.note ?? null}, ${options.actor ?? null})`
    await broadcast('records.documents', 'document.moved', { id: documentId, from: current.status, to })
    return { from: current.status }
  })
}

export async function listMovements(documentId: string): Promise<Movement[]> {
  return sql<Movement>`
    select id::text, from_status, to_status, note, actor, created_at from records_movements
    where tenant_id = ${useTenant()} and document_id = ${documentId} order by id`
}

export async function routingWorkflowOf(documentId: string): Promise<string | null> {
  const [row] = await sql<{ routing_workflow_id: string | null }>`
    select routing_workflow_id from records_documents where tenant_id = ${useTenant()} and id = ${documentId}`
  if (!row) throw errors.notFound('records.document.not_found', 'Document not found.')
  return row.routing_workflow_id
}

export async function setRoutingWorkflow(documentId: string, workflowId: string): Promise<void> {
  await sql`update records_documents set routing_workflow_id = ${workflowId} where tenant_id = ${useTenant()} and id = ${documentId}`
}
