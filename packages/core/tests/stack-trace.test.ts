import { afterEach, expect, test } from 'bun:test'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { errorLocation, STACK_MAPS_FILE } from '../src'
import { forgetStackMaps, readableStack } from '../src/stack-trace'

const root = join(import.meta.dir, `.tmp-stack-${process.pid}`)
const main = globalThis as { __nitro_main__?: string }
afterEach(() => {
  delete main.__nitro_main__
  forgetStackMaps()
  rmSync(root, { recursive: true, force: true })
})

const stackOf = (...frames: string[]) => ['TypeError: no', ...frames.map((frame) => `    at ${frame}`)].join('\n')
/** Line 3 of `index.mjs` is line 2 of a service, and line 1 of the chunk is line 9 of a package. */
const MAPS = {
  'index.mjs': { version: 3, sources: ['../../modules/notes/services/total.ts'], names: [], mappings: ';;AACA' },
  '_chunks/lib.mjs': { version: 3, sources: ['../../../node_modules/lib/index.js'], names: [], mappings: 'AAQA' },
}
const build = (dir: string) => {
  mkdirSync(join(root, dir), { recursive: true })
  writeFileSync(join(root, dir, STACK_MAPS_FILE), JSON.stringify(MAPS))
  // Another test of the same process may have read them before.
  forgetStackMaps()
  main.__nitro_main__ = Bun.pathToFileURL(join(root, dir, 'index.mjs')).href
}

test('an error of a build says the files of the application, in an executable and out of one', () => {
  build('server')
  const here = join(root, 'server')
  const wanted = stackOf('fold (node_modules/lib/index.js:9:1)', 'total (modules/notes/services/total.ts:2:1)', 'node:events:3869:6')
  expect(readableStack(stackOf(`fold (${here}/_chunks/lib.mjs:1:5)`, `total (${here}/index.mjs:3:7)`, 'node:events:3869:6'))).toBe(wanted)
  // From the folder of the build, whatever the one it runs in, and by the name of the entry that was compiled.
  expect(readableStack(stackOf('fold (./.output/server/_chunks/lib.mjs:1:5)', 'total (./.output/server/index.compiled.mjs:3:7)', 'node:events:3869:6'))).toBe(wanted)
  const error = Object.assign(new TypeError('no'), { stack: stackOf('fold (./.output/server/_chunks/lib.mjs:1:5)', 'node:events:3869:6', './.output/server/index.compiled.mjs:3:7') })
  expect(errorLocation(error)).toBe('modules/notes/services/total.ts:2')
  // A file of the same name somewhere else is not of the build.
  expect(readableStack(stackOf('x (/srv/other/index.mjs:3:7)'))).toBe(stackOf('x (/srv/other/index.mjs:3:7)'))
})

test('without the maps, or with a file that is broken, a stack is as it came', () => {
  const stack = stackOf('total (./.output/server/index.compiled.mjs:3:7)')
  expect(readableStack(stack)).toBe(stack)
  build('server')
  writeFileSync(join(root, 'server', STACK_MAPS_FILE), '{ "index.mjs"')
  forgetStackMaps()
  expect(readableStack(stack)).toBe(stack)
  const from = (frame: string) => errorLocation(Object.assign(new Error('x'), { stack: stackOf(frame) }))
  expect([from('total (/srv/app/modules/a/b.ts:4:1)'), from('node:events:3869:6'), from('native:1:2'), from('app.ts:7:1'), from('x (/srv/app/node_modules/lib/a.js:1:1)')]).toEqual(['/srv/app/modules/a/b.ts:4', null, null, 'app.ts:7', null])
})
