import { serveSignedFile } from '../storage'

export default (event: { req: Request }) => serveSignedFile(event.req)
