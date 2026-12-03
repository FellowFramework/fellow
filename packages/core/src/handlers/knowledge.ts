import { knowledgeHandler } from '../knowledge'

export default (event: { req: Request }) => knowledgeHandler(event.req)
