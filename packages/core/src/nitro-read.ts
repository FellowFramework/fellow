/**
 * The reader of `fellow dev` (`readApart` in `nitro.ts`), in a process that lives for one reading. To know what a contract
 * says its file has to run, and somebody is still writing it: here a file that threw is read again when it is mended, the ones
 * it imports are as they were saved, and a timer or a promise that its top leaves behind ends with the process.
 */
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { FellowError } from './errors'
import { devParts, routeState, type DevAnswer, type RouteState } from './nitro'

const [root, ...files] = process.argv.slice(2) as [string, ...string[]]
const send = (message: DevAnswer | { at: string }) => process.send!(message)
const onFile = (at: string) => send({ at })
// What a file starts and nobody waits for fails in the server too, which says it. Ctrl+C is for `fellow dev`, which ends this.
for (const event of ['unhandledRejection', 'uncaughtException', 'SIGINT']) process.on(event, () => {})
process.on('disconnect', () => process.exit())

try {
  if (files.length > 0) {
    const routes: RouteState[] = []
    for (const file of files) {
      onFile(file)
      // One that does not load is left out: the bundler says why.
      const contract = await import(pathToFileURL(join(root, file)).href).then((module) => module.default?.contract, () => null)
      if (contract) routes.push(routeState(file, contract))
    }
    send({ routes })
  } else {
    send(await devParts(root, onFile))
  }
} catch (cause) {
  const { code, message } = cause instanceof FellowError ? cause : { code: 'project.invalid', message: cause instanceof Error ? cause.message : String(cause) }
  send({ failed: { code, message } })
}
