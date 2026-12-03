import { definePage, z } from '@fellowframework/core'

export default definePage({
  id: 'records.documents.index',
  path: '/records/documents',
  component: 'records/documents/Index',
  summary: 'Documents list',
  props: z.object({ title: z.string() }),
  access: { permission: 'records.document.read' },
  tenant: 'required',
  handler: () => ({ title: 'Documents' }),
})
