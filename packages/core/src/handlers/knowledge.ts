import { knowledgeHandler } from '../knowledge'

export default (event: { req: Request & { ip?: string } }) => knowledgeHandler(event.req, { ip: event.req.ip })
