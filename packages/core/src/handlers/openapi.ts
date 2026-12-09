import { openApiHandler } from '../openapi'

export default (event: { req: Request & { ip?: string } }) => openApiHandler(event.req, { ip: event.req.ip })
