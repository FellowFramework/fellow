import { eventStreamHandler } from '../broadcast'

export default (event: { req: Request }) => eventStreamHandler(event.req)
