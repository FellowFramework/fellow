import { opsDashboardStreamHandler } from '../ops-dashboard'

export default (event: { req: Request & { ip?: string } }) => opsDashboardStreamHandler(event.req, { ip: event.req.ip })
