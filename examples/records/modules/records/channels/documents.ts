import { defineChannel } from '@fellowframework/core'

/** Live updates of the document list (`subscribeChannel('records.documents', ...)` in pages). */
export default defineChannel({ name: 'records.documents', permission: 'records.document.read' })
