import { setDefaultTimeout } from 'bun:test'

// Many tests start the CLI, or a server, in processes of their own: the 5 s of Bun are not enough on a busy computer.
setDefaultTimeout(30_000)
