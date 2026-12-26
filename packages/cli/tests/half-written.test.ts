import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { Diagnostic } from '@fellowframework/core'
import { fellowHandlers } from '@fellowframework/core/nitro'

// An agent, and `fellow dev`, read the project while somebody writes it. A route without its `access` yet is a finding, and
// never a failure of the command that was asked about something else.
const bin = join(import.meta.dir, '..', 'src', 'bin.ts')
const base = join(import.meta.dir, `.tmp-half-${process.pid}`)

const ROUTE = {
  id: "'notes.note.list'",
  method: "'GET'",
  path: "'/api/notes/:id'",
  input: '{ params: z.object({ id: z.string() }) }',
  output: 'z.object({ ok: z.boolean() })',
  access: "{ permission: 'notes.note.read' }",
  tenant: "'required'",
  handler: '() => ({ ok: true })',
}
const route = (without?: string, over: Record<string, string> = {}) =>
  `import { defineRoute, z } from '@fellowframework/core'\nexport default defineRoute({\n${Object.entries({ ...ROUTE, ...over }).filter(([part]) => part !== without).map(([part, value]) => `  ${part}: ${value},`).join('\n')}\n})\n`
const FILE = 'modules/notes/routes/note.list.ts'

/** What was left half done, and the finding that has to say it. */
const STATES: Record<string, { files: Record<string, string>; id: string; says: string }> = {
  ...Object.fromEntries(['id', 'path', 'method', 'handler'].map((part) => [`no ${part}`, { files: { [FILE]: route(part) }, id: 'FW-LOAD-002', says: `no \`${part}\`` }])),
  'no access': { files: { [FILE]: route('access') }, id: 'FW-ROUTE-007', says: 'no server-side authorization' },
  'empty access': { files: { [FILE]: route(undefined, { access: '{}' }) }, id: 'FW-ROUTE-007', says: 'no server-side authorization' },
  'access of a list': { files: { [FILE]: route(undefined, { access: "{ permission: ['notes.note.read'] as never }" }) }, id: 'FW-ROUTE-007', says: 'one permission, written as text' },
  'no tenant': { files: { [FILE]: route('tenant') }, id: 'FW-ROUTE-009', says: 'tenant' },
  'no output': { files: { [FILE]: route('output') }, id: 'FW-ROUTE-004', says: 'no output schema' },
  'address half typed': { files: { [FILE]: route(undefined, { path: "'/api/notes/:'" }) }, id: 'FW-ROUTE-019', says: 'does not take the address `/api/notes/:`: invalid param name' },
  'the same part twice in an address': { files: { [FILE]: route(undefined, { path: "'/api/notes/:id/:id'" }) }, id: 'FW-ROUTE-019', says: 'duplicate param name "id"' },
  'empty route': { files: { [FILE]: '' }, id: 'FW-LOAD-002', says: 'defineRoute' },
  'half a route': { files: { [FILE]: route().slice(0, 150) }, id: 'FW-LOAD-001', says: 'Failed to load' },
  'input that is no schema': { files: { [FILE]: route(undefined, { input: '{ query: { page: 1 } }' }) }, id: 'FW-LOAD-002', says: 'no `input.query`' },
  'output that is no schema': { files: { [FILE]: route(undefined, { output: '{ ok: true }' }) }, id: 'FW-ROUTE-004', says: 'no output schema' },
  'module without its parts': { files: { 'modules/notes/module.ts': "export default { id: 'notes', version: '1.0.0', name: 'Notes', description: 'Notes.' }\n" }, id: 'FW-LOAD-002', says: 'defineModule' },
  'schedule without its job': { files: { 'modules/notes/schedules/daily.ts': "export default { name: 'notes.daily', cron: '0 6 * * *' }\n" }, id: 'FW-LOAD-002', says: 'defineSchedule' },
  'job without a name': { files: { 'modules/notes/jobs/send.ts': 'export default { handler: () => {} }\n' }, id: 'FW-LOAD-002', says: 'defineJob' },
  'empty app': { files: { 'app.ts': '' }, id: 'FW-LOAD-002', says: 'defineApp' },
  'half a package.json': { files: { 'package.json': '{ "name": "notes", "depend' }, id: 'FW-LOAD-001', says: 'could not be read' },
}

async function fellow(root: string, ...args: string[]) {
  const child = Bun.spawn([process.execPath, bin, ...args, '--json', '--cwd', root], { stdout: 'pipe', stderr: 'pipe', env: { ...process.env, DATABASE_URL: '', FELLOW_NO_LOG: '1' } })
  const stdout = await new Response(child.stdout).text()
  return { exitCode: await child.exited, ...(JSON.parse(stdout) as { diagnostics: Diagnostic[] }) }
}

const WHOLE = {
  'package.json': JSON.stringify({ name: 'notes', private: true, type: 'module' }),
  'app.ts': "import { defineApp } from '@fellowframework/core'\nexport default defineApp({})\n",
  'modules/notes/module.ts': "import { defineModule } from '@fellowframework/core'\nexport default defineModule({ id: 'notes', version: '1.0.0', name: 'Notes', description: 'Notes.', fellow: '^1.0.0-alpha.0', permissions: { 'notes.note.read': 'Read notes' } })\n",
  [FILE]: route(),
}
const rootOf = (state: string) => join(base, state.replaceAll(/\W/g, '-'))
const write = (root: string, files: Record<string, string>) => {
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, file)), { recursive: true })
    writeFileSync(join(root, file), text)
  }
}
beforeAll(() => {
  for (const [state, { files }] of [...Object.entries(STATES), ['finished', { files: {} }] as const]) write(rootOf(state), { ...WHOLE, ...files })
})
afterAll(() => rmSync(base, { recursive: true, force: true }))

test('the finished project has no errors, so what follows comes from what is missing', async () => {
  const { exitCode, diagnostics } = await fellow(rootOf('finished'), 'check', '--no-types')
  expect({ exitCode, errors: diagnostics.filter(({ severity }) => severity === 'error') }).toEqual({ exitCode: 0, errors: [] })
})

for (const [state, { id, says }] of Object.entries(STATES)) {
  test(`${state}: the check says it, and the other commands answer`, async () => {
    const root = rootOf(state)
    const [check, ...others] = await Promise.all([
      fellow(root, 'check', '--no-types'),
      ...[['context', 'list the notes'], ['context', 'list the notes', '--pack'], ['intel'], ['openapi'], ['knowledge'], ['approvals'], ['make:route', 'notes.note.send', '--dry-run'], ['schedule:list'], ['upgrade:check']].map((command) => fellow(root, ...command)),
    ])
    expect(check!.exitCode).toBe(1)
    expect(check!.diagnostics.filter(({ severity }) => severity === 'error')).toContainEqual(expect.objectContaining({ id, message: expect.stringContaining(says) }))
    // 70 is a failure of Fellow itself.
    expect(others.flatMap(({ exitCode, diagnostics }) => (exitCode === 70 ? diagnostics : []))).toEqual([])
  })
}

/** What the server answers all the same: an application may have it for years. A finding may say it, and nothing stops. */
const SERVED: Record<string, { files: Record<string, string>; says?: string }> = {
  'path without a slash': { files: { [FILE]: route(undefined, { path: "'api/notes'", input: '{}' }) } },
  'method in lower case': { files: { [FILE]: route(undefined, { method: "'get'" }) } },
  'empty id': { files: { [FILE]: route(undefined, { id: "''" }) }, says: 'FW-ROUTE-001' },
  'an input the server does not read': { files: { [FILE]: route(undefined, { input: "{ params: z.object({ id: z.string() }), headers: { 'x-a': 'b' } }" }) } },
  'no tenant in the contract': { files: { [FILE]: route('tenant') }, says: 'FW-ROUTE-009' },
  'package.json as Bun reads it': { files: { 'package.json': '\uFEFF{\n  // The name of the application\n  "name": "notes",\n  "type": "module",\n}\n' } },
  'app.ts that gives the default of another file': { files: { 'app.ts': "export { extra, default } from './config/app'\n", 'config/app.ts': "import { defineApp } from '@fellowframework/core'\nexport const extra = 1\nexport default defineApp({})\n" } },
  'app.ts with a comment in its export': { files: { 'app.ts': "import { defineApp } from '@fellowframework/core'\nconst app = defineApp({})\nexport { app as /* what the server starts */ default }\n" } },
  'app.ts in CommonJS': { files: { 'app.ts': "const { defineApp } = require('@fellowframework/core')\nmodule.exports = defineApp({})\n" } },
  'app.ts with export =': { files: { 'app.ts': "import { defineApp } from '@fellowframework/core'\nexport = defineApp({})\n" } },
  'app.ts without a session': { files: { 'app.ts': "import { defineApp } from '@fellowframework/core'\nexport default defineApp({ session: null as never, security: null as never })\n" } },
}
for (const [state, { files, says }] of Object.entries(SERVED)) {
  test(`${state}: the server and the build go on`, async () => {
    const root = rootOf(`served ${state}`)
    write(root, { ...WHOLE, ...files })
    const errors = (await fellow(root, 'check', '--no-types')).diagnostics.filter(({ severity }) => severity === 'error')
    expect(errors.map(({ id }) => id)).toEqual(says ? [says] : [])
    // What `fellow dev` and `fellow build` register.
    expect((await fellowHandlers(root)).some(({ handler }) => handler.endsWith(FILE))).toBe(true)
  })
}

describe('an error of the application is told with its place, and not as a failure of Fellow', () => {
  const failing = async (folder: string, files: Record<string, string>, through = folder) => {
    write(rootOf('failing') + folder, { ...WHOLE, ...files })
    const { exitCode, diagnostics } = await fellow(rootOf('failing') + through, 'schedule:list')
    return { exitCode, ...diagnostics[0]! }
  }
  const THROWS = { 'app.ts': "\nthrow new Error('no key for the partner')\nexport default {}\n" }
  const said = { exitCode: 1, id: 'FW-CLI-071', file: 'app.ts', line: 2, message: expect.stringContaining('no key for the partner') }

  test('in any folder, and through a link to it', async () => {
    expect(await failing('/plain', THROWS)).toMatchObject(said)
    expect(await failing('/with a space (and more)', THROWS)).toMatchObject(said)
    symlinkSync(`${rootOf('failing')}/plain`, `${rootOf('failing')}/link`, 'dir')
    expect(await failing('/plain', THROWS, '/link')).toMatchObject(said)
  })
  test('in another package of the same repository', async () => {
    const shared = (code: string) => {
      write(`${rootOf('failing')}/mono`, { 'packages/shared/package.json': '{ "name": "@acme/shared", "type": "module", "exports": "./index.ts" }', 'packages/shared/index.ts': code })
      return failing('/mono/apps/api', { 'app.ts': "import { defineApp } from '@fellowframework/core'\nimport { key } from '../../packages/shared'\nexport default defineApp({ ssr: key })\n" })
    }
    const inShared = { ...said, file: '../../packages/shared/index.ts' }
    expect(await shared("\nif (!process.env.NOT_THERE) throw new Error('no key for the partner')\nexport const key = true\n")).toMatchObject(inShared)
    expect(await shared("\nexport { key } from './not-there'\n")).toMatchObject({ ...inShared, message: expect.stringContaining('./not-there') })
    expect(await shared('\nexport const key = {\n')).toMatchObject({ exitCode: 1, id: 'FW-CLI-071', file: inShared.file })
  })
  test('an import that leads nowhere is of who wrote it', async () => {
    expect(await failing('/import', { 'app.ts': "import { defineApp } from '@fellowframework/core'\nimport { key } from './not-there'\nexport default defineApp({ ssr: key })\n" })).toMatchObject({ exitCode: 1, id: 'FW-CLI-071', file: 'app.ts', line: 2, message: expect.stringContaining('./not-there') })
  })
  test('so is a name that nobody exports, of a file or of Fellow', async () => {
    const asks = (line: string) => failing('/name', { 'app.ts': `import { defineApp } from '@fellowframework/core'\n${line}\nexport default defineApp({ ssr: !!key })\n`, 'lib/key.ts': 'export const other = true\n' })
    for (const line of ["import { key } from './lib/key'", "import key from './lib/key'"]) expect(await asks(line)).toMatchObject({ exitCode: 1, id: 'FW-CLI-071', file: 'lib/key.ts' })
    const ofFellow = await asks("import { defineThing as key } from '@fellowframework/core'")
    expect(ofFellow).toMatchObject({ exitCode: 1, id: 'FW-CLI-071', message: expect.stringContaining("'defineThing'") })
    expect(ofFellow).not.toHaveProperty('file')
  })
  test('a schema that refuses the environment says which field', async () => {
    expect(await failing('/schema', { 'app.ts': "import { defineApp, z } from '@fellowframework/core'\nz.object({ PARTNER: z.string() }).parse({})\nexport default defineApp({})\n" })).toMatchObject({ exitCode: 1, id: 'FW-CLI-071', message: expect.stringContaining('PARTNER: ') })
  })
  test('a folder that is not there is a wrong command', async () => {
    expect(await fellow(rootOf('nowhere'), 'check')).toMatchObject({ exitCode: 2, diagnostics: [{ id: 'FW-CLI-001', message: expect.stringContaining('There is no folder') }] })
  })
  test('a bunfig.toml half written does not stop the check', async () => {
    write(rootOf('bunfig'), { ...WHOLE, 'bunfig.toml': '[install\n' })
    const { exitCode, diagnostics } = await fellow(rootOf('bunfig'), 'check', '--no-types')
    expect({ exitCode, said: diagnostics.filter(({ file }) => file === 'bunfig.toml').map(({ id }) => id) }).toEqual({ exitCode: 0, said: ['FW-LINT-002'] })
  })
})
