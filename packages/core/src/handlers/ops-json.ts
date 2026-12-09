import { opsDashboardHandler } from '../ops-dashboard'

export default (event: { req: Request & { ip?: string } }) => opsDashboardHandler(event.req, 'json', { ip: event.req.ip })
