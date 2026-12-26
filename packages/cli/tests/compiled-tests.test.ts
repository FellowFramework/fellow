import { afterAll, beforeAll, expect, test } from 'bun:test'
import { cpSync, mkdirSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { Diagnostic } from '@fellowframework/core'

const bin = join(import.meta.dir, '../src/bin.ts')
const root = join(import.meta.dir, `.tmp-compiled-${process.pid}`)
const FILES: Record<string, string> = {
  'package.json': '{ "name": "compiled", "type": "module" }',
  'tsconfig.json': '{ "compilerOptions": { "target": "ESNext", "module": "Preserve", "moduleResolution": "bundler", "strict": true, "noEmit": true, "skipLibCheck": true, "allowImportingTsExtensions": true, "types": ["bun"] }, "include": ["modules", "app.ts"] }',
  'app.ts': "import { defineApp } from '@fellowframework/core'\n\nexport default defineApp({})\n",
  'modules/notes/module.ts': "import { defineModule } from '@fellowframework/core'\n\nexport default defineModule({ id: 'notes', version: '0.1.0', name: 'Notes', fellow: '*', dependencies: {}, permissions: {} })\n",
  'modules/notes/routes/hello.get.ts': "import { defineRoute, z } from '@fellowframework/core'\n\nexport default defineRoute({ id: 'notes.hello.get', method: 'GET', path: '/api/hello', access: 'public', tenant: 'none', output: z.object({ said: z.string() }), handler: () => ({ said: 'hello' }) })\n",
  // Nothing here imports the route: the application is put together from the folder, as on the server.
  'modules/notes/tests/hello.test.ts': "import { expect, test } from 'bun:test'\nimport { createTestApp } from '@fellowframework/core/testing'\n\ntest('says hello', async () => {\n  const app = await createTestApp({ root: process.cwd(), migrate: false })\n  expect(await app.call('notes.hello.get')).toMatchObject({ status: 200 })\n  await app.close()\n})\n",
}

beforeAll(() => {
  for (const [file, text] of Object.entries(FILES)) {
    mkdirSync(dirname(join(root, file)), { recursive: true })
    writeFileSync(join(root, file), text)
  }
  // A copy, as `bun install` leaves it: of the framework beside the application, Bun compiles more than of a package.
  const core = join(import.meta.dir, '../../core')
  for (const part of ['src', 'package.json', 'manifest.json']) cpSync(join(core, part), join(root, 'node_modules/@fellowframework/core', part), { recursive: true })
  for (const name of readdirSync(join(core, 'node_modules'))) if (!name.startsWith('.') && name !== '@fellowframework') symlinkSync(realpathSync(join(core, 'node_modules', name)), join(root, 'node_modules', name))
})
afterAll(() => rmSync(root, { recursive: true, force: true }))

test('the tests of an application run compiled, with the files that the framework finds by itself', async () => {
  for (const flags of [[], ['--aot']]) {
    const child = Bun.spawn([process.execPath, bin, 'test', ...flags, '--json', '--cwd', root], { stdout: 'pipe', stderr: 'pipe', env: { ...process.env, FELLOW_NO_LOG: '1', DATABASE_URL: '' } })
    const { data, diagnostics } = JSON.parse(await new Response(child.stdout).text()) as { data: { tests: number; category: string }; diagnostics: Diagnostic[] }
    expect([flags, await child.exited, data.category, data.tests, diagnostics.map(({ message }) => message)]).toEqual([flags, 0, 'pass', 1, []])
  }
}, 60_000)
