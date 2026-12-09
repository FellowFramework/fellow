import { eventStreamHandler } from '../broadcast'

export default (event: { req: Request & { ip?: string } }) => eventStreamHandler(event.req, { ip: event.req.ip })
