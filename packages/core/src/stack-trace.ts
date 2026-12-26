import { readFileSync } from 'node:fs'
import { SourceMap, type SourceMapPayload } from 'node:module'
import { dirname, join, posix } from 'node:path'
import { fileURLToPath } from 'node:url'

/** Beside the server: from each file of the build to the files it was made of. Positions only, and no source code. */
export const STACK_MAPS_FILE = 'stack-maps.json'

/** The paths in the maps begin here, at the folder of the server. */
const SERVER = '.output/server'
/** `at handler (./.output/server/index.mjs:1893:25)`: Bun says it from the folder of the build in an executable, and from the root of the disk in the others. */
const FRAME = /((?:[A-Za-z]:|\.)?[\\/][^\s():]*?)([\w.-]+\.mjs):(\d+):(\d+)/g

let maps: Map<string, SourceMap> | undefined
let server: string | undefined

function read(): Map<string, SourceMap> {
  if (maps) return maps
  maps = new Map()
  const entry = (globalThis as { __nitro_main__?: string }).__nitro_main__
  if (!entry) return maps
  try {
    server = dirname(fileURLToPath(entry))
    for (const [file, payload] of Object.entries(JSON.parse(readFileSync(join(server, STACK_MAPS_FILE), 'utf8')) as Record<string, SourceMapPayload>)) maps.set(file, new SourceMap(payload))
  } catch {
    // A build without them: the frames stay as they are.
  }
  return maps
}

/** For tests: the maps are read again. */
export function forgetStackMaps(): void {
  maps = undefined
}

/**
 * A stack with the files of the application, and not the one file that the build made of them: `modules/notes/services/total.ts:12:5`.
 * The maps are read at the first error. Outside a build, the stack is as it came.
 */
export function readableStack(stack: string): string {
  const known = read()
  if (known.size === 0) return stack
  return stack.replace(FRAME, (frame, folder: string, name: string, line: string, column: string) => {
    const place = folder.replaceAll('\\', '/')
    const inside = place.startsWith(`./${SERVER}/`) ? place.slice(SERVER.length + 3) : place.startsWith(`${server!.replaceAll('\\', '/')}/`) ? place.slice(server!.length + 1) : null
    if (inside === null) return frame
    const file = inside + name.replace(/^index\.compiled\.mjs$/, 'index.mjs')
    const found = known.get(file)?.findEntry(Number(line) - 1, Number(column) - 1)
    if (!found || !('originalSource' in found) || !found.originalSource) return frame
    return `${posix.normalize(posix.join(SERVER, posix.dirname(file), found.originalSource))}:${found.originalLine + 1}:${found.originalColumn + 1}`
  })
}
