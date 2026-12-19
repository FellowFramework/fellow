import { opsDashboardActionHandler } from '../ops-dashboard'

export default (event: { req: Request & { ip?: string } }) => opsDashboardActionHandler(event.req, { ip: event.req.ip })
