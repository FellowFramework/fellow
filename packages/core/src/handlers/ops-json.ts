import { opsDashboardHandler } from '../ops-dashboard'

export default (event: { req: Request }) => opsDashboardHandler(event.req, 'json')
