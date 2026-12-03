import { defineModule } from '@fellowframework/core'

export default defineModule({
  id: 'records',
  version: '0.2.0',
  name: 'Records',
  description: 'Electronic protocol: registration and tracking of official documents.',
  fellow: '^1.0.0-alpha.0',
  dependencies: {},
  events: { publishes: ['records.document.created'], consumes: [] },
  requires: ['database', 'queue', 'scheduler'],
  navigation: [{ label: 'Records', path: '/records/documents', permission: 'records.document.read' }],
  permissions: {
    'records.document.create': 'Create documents',
    'records.document.read': 'Read documents',
    'records.document.route': 'Send documents for review',
    'records.document.decide': 'Approve or reject documents under review',
  },
  roles: {
    'records.clerk': { description: 'Registers, consults and routes documents', permissions: ['records.document.create', 'records.document.read', 'records.document.route'] },
    'records.reviewer': { description: 'Reviews routed documents', permissions: ['records.document.read', 'records.document.decide'] },
    'records.viewer': { description: 'Consults documents', permissions: ['records.document.read'] },
  },
})
