import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { ACCESS_FILE, accessDigest, declarationsOf, declaredApprovals, readAccess, widenedAccess, writeAccess, type AccessSurface } from '../src/agent/access'
import { readApprovals, recordApproval, splitDefineApp, withoutComments } from '../src/agent/approvals'
import { inTerminal, withoutTerminal } from './terminal'

const bin = join(import.meta.dir, '../src/bin.ts')
const root = join(import.meta.dir, `.tmp-access-${process.pid}`)
const env = { ...process.env, DATABASE_URL: '', FELLOW_SECRET: 'a-secret-for-tests-only-0123456789' }

const fellow = (...args: string[]) => withoutTerminal(root, env, ...args)
const person = (answer: 'y' | 'n', ...args: string[]) => inTerminal(root, env, answer, ...args)
const waiting = async () => (await fellow('check', '--no-types')).result.diagnostics.filter((d) => d.id === 'FW-APPROVAL-003').map((d) => d.message)
const edit = (file: string, from: string | RegExp, to: string) => {
  const path = join(root, file)
  const before = readFileSync(path, 'utf8')
  const after = before.replace(from, to)
  if (after === before) throw new Error(`${file} does not have ${from}`)
  writeFileSync(path, after)
  return () => writeFileSync(path, before)
}

const surface = (over: Partial<AccessSurface> = {}): AccessSurface => ({
  roles: { 'notes.editor': ['notes.note.read', 'notes.note.write'] },
  entries: { 'notes.note.list': 'notes.note.read', 'notes.note.delete': 'notes.note.write', 'home.page': 'public', 'channel notes': 'tenant' },
  checks: { notes: ["if (note.owner !== identity.subject) throw errors.forbidden('notes.not_yours', 'Not yours.')"] },
  signIn: { 'modules/accounts/services/accounts.ts authenticate': 'd1' },
  policies: { 'modules/notes/policies/note.ts notePolicy': 'p1' },
  app: { bearer: 'b1' },
  ...over,
})
const changes = (over: Partial<AccessSurface>) => widenedAccess(surface(), surface(over)).map((change) => change.text)

describe('what a person has to approve', () => {
  test('more access waits: a role, a route, a channel, a check that left', () => {
    expect(changes({ roles: { 'notes.editor': ['notes.note.delete', 'notes.note.read', 'notes.note.write'] } })).toEqual(['role notes.editor also gets notes.note.delete'])
    expect(changes({ roles: { ...surface().roles, 'notes.guest': ['notes.note.read'] } })).toEqual(['role notes.guest is new and gets notes.note.read'])
    const entries = surface().entries
    expect(changes({ entries: { ...entries, 'notes.note.list': 'public' } })).toEqual(['notes.note.list answered to notes.note.read, and now to public'])
    expect(changes({ entries: { ...entries, 'notes.note.list': 'authenticated' } })).toEqual(['notes.note.list answered to notes.note.read, and now to authenticated'])
    expect(changes({ entries: { ...entries, 'notes.note.delete': 'notes.note.read' } })).toEqual(['notes.note.delete answered to notes.note.write, and now to notes.note.read'])
    expect(changes({ entries: { ...entries, 'notes.note.list': 'notes.note.read, without a tenant' } })).toHaveLength(1)
    expect(changes({ entries: { ...entries, 'notes.export': 'public' } })).toEqual(['notes.export is new and public: it answers without a login'])
    expect(changes({ checks: {} })).toEqual([expect.stringContaining('a check left the module notes: if (note.owner')])
  })

  test('sign-in code, policies and the access options of app.ts wait when they change at all', () => {
    expect(changes({ signIn: { 'modules/accounts/services/accounts.ts authenticate': 'd2' } })).toEqual(['sign-in code changed: authenticate in modules/accounts/services/accounts.ts'])
    expect(changes({ signIn: { ...surface().signIn, 'modules/api/routes/key.create.ts default': 'd3' } })).toEqual(['sign-in code is new: modules/api/routes/key.create.ts'])
    expect(changes({ signIn: {} })).toEqual(['sign-in code left: authenticate in modules/accounts/services/accounts.ts'])
    expect(changes({ policies: { 'modules/notes/policies/note.ts notePolicy': 'p2' } })).toEqual(['policy changed: notePolicy in modules/notes/policies/note.ts'])
    expect(changes({ app: { bearer: 'b2' } })).toEqual(['`bearer` in app.ts changed'])
    expect(changes({ app: {} })).toEqual(['`bearer` in app.ts was removed'])
  })

  test('less access, new protected routes and moved code do not', () => {
    const entries = surface().entries
    expect(changes({ roles: { 'notes.editor': ['notes.note.read'] } })).toEqual([])
    expect(changes({ roles: {} })).toEqual([])
    expect(changes({ entries: { ...entries, 'home.page': 'authenticated', 'notes.note.create': 'notes.note.write', 'notes.me': 'authenticated' } })).toEqual([])
    expect(changes({ entries: { 'home.page': 'public' }, checks: {} })).toEqual([])
    expect(changes({ checks: { notes: [...surface().checks.notes!, 'if (!hasPermission(identity, x)) return null'] } })).toEqual([])
    expect(changes({ signIn: { 'modules/accounts/services/sign-in.ts signIn': 'd1' } })).toEqual([])
  })
})

describe('reading the code', () => {
  test('a file is split by what starts in the first column', () => {
    const code = "import x from 'y'\nconst a = 1\nexport async function b() {\n  const inner = 1\n}\nexport default defineRoute({\n  handler() {},\n})\n"
    expect(declarationsOf(code).map(({ name }) => name)).toEqual(['a', 'b', 'default'])
    expect(declarationsOf(code)[1]!.text).toBe('export async function b() { const inner = 1 }')
  })

  test('app.ts is read option by option, with code around it, and never run', () => {
    const code = withoutComments("import { key } from './infra/key'\nif (!process.env.X) throw new Error('no')\nexport default defineApp({\n  /* a, b */ loginPath: '/in,{', // }\n  bearer: [key({ a: [1, 2] })],\n  boot() { go() },\n  ...rest,\n})\nexport const y = 1\n")
    expect(splitDefineApp(code)?.options.map(({ key }) => key)).toEqual(['loginPath', 'bearer', 'boot', null])
    expect(splitDefineApp('export default defineApp(options)')).toBeNull()
  })
})

describe('in an application', () => {
  beforeAll(async () => {
    const child = Bun.spawn(['bun', bin, 'new', 'accessapp', '--template', 'saas', '--workspace', '--dir', root, '--json'], { stdout: 'ignore', stderr: 'ignore', env })
    expect(await child.exited).toBe(0)
    Bun.spawnSync(['git', 'init', '-q'], { cwd: root })
    // What it needs to build, in the place of `bun install`.
    symlinkSync(join(import.meta.dir, '../../../examples/records/node_modules'), join(root, 'node_modules'), 'dir')
  })
  afterAll(() => rmSync(root, { recursive: true, force: true }))

  test('a new application asks for the lock and starts from what its template gives', async () => {
    expect(declaredApprovals(root).has('auth.change')).toBe(true)
    expect(readApprovals(root)).toMatchObject([{ action: 'auth.change', target: 'access', approvedBy: 'fellow new', digest: accessDigest(readAccess(root)!) }])
    expect(readAccess(root)).toMatchObject({ entries: { 'accounts.login.show': 'public', 'accounts.me.show': 'authenticated, without a tenant' } })
    expect(await waiting()).toEqual([])
  })

  test('nothing is approved without a person', async () => {
    rmSync(join(root, '.fellow/approvals.json'))
    rmSync(join(root, ACCESS_FILE))
    expect(await waiting()).toEqual([expect.stringContaining('nobody approved it yet')])
    expect((await fellow('check', '--no-types')).exitCode).toBe(0)
    expect((await fellow('check', '--no-types', '--strict')).exitCode).toBe(1)
    const pending = await fellow('approvals', '--pending')
    expect(pending.result.data.pending).toMatchObject([{ action: 'auth.change', target: 'access', command: 'fellow approve auth.change access' }])
    expect((await fellow('approve')).result.diagnostics[0]!.id).toBe('FW-APPROVAL-002')
    expect(existsSync(join(root, ACCESS_FILE))).toBe(false)
  })

  test('a person reads the access and approves it, in a terminal', async () => {
    const refused = await person('n', 'approve')
    expect(refused).toMatchObject({ exitCode: 1 })
    expect(refused.screen).toContain('routes answer without a login: accounts.login.show, accounts.session.create')
    expect(refused.screen).toContain('sign-in code: modules/accounts/routes/session.create.ts, authenticate in modules/accounts/services/accounts.ts')
    expect(existsSync(join(root, ACCESS_FILE))).toBe(false)
    const approved = await person('y', 'approve')
    expect(approved).toMatchObject({ exitCode: 0 })
    expect(approved.screen).toContain('Commit .fellow/approvals.json and .fellow/access.json')
    expect(readApprovals(root)).toMatchObject([{ action: 'auth.change', target: 'access', digest: accessDigest(readAccess(root)!) }])
    expect(await waiting()).toEqual([])
    expect((await person('y', 'approve')).screen).toContain('No pending approvals.')
  }, 60_000)

  test('a login that stops checking the password waits, and going back clears it', async () => {
    const service = 'modules/accounts/services/accounts.ts'
    const undo = edit(service, /verifyPassword\(/, 'Boolean(')
    expect(await waiting()).toEqual([expect.stringContaining(`authenticate in ${service}`)])
    const pending = await fellow('approvals', '--pending')
    expect(pending.result.data.pending[0].why).toContain(`sign-in code`)
    undo()
    expect(await waiting()).toEqual([])
    const comment = edit(service, 'export async function authenticate(', '/** Says who signs in. */\nexport async function authenticate(')
    expect(await waiting()).toEqual([])
    comment()
  }, 60_000)

  test('what says the roles of a session waits when it changes, wherever it is written', async () => {
    const service = 'modules/accounts/services/accounts.ts'
    const says = "`session` in app.ts changed, or what its `current` does"
    // `currentMembership` is written in the service, and app.ts takes it from `public.ts` of its module.
    const more = edit(service, 'return membership ?? null', "return membership ? { ...membership, roles: [...membership.roles, 'accounts.owner'] } : null")
    expect(await waiting()).toEqual([expect.stringContaining(says)])
    more()
    expect(await waiting()).toEqual([])

    // The same one under another name, called by a function of app.ts.
    const written = edit(service, /$/, "\nexport const greeting = () => 'Good morning'\n")
    const imported = edit('app.ts', 'import { currentMembership } from', 'import { currentMembership as rolesNow } from')
    const called = edit('app.ts', 'session: { current: currentMembership }', 'session: { current: (session) => rolesNow(session) }')
    expect(await waiting()).toEqual([expect.stringContaining(says)])
    expect((await person('y', 'approve')).exitCode).toBe(0)
    expect(await waiting()).toEqual([])
    edit(service, 'return membership ?? null', "return membership ? { ...membership, roles: [...membership.roles, 'accounts.owner'] } : null")
    expect(await waiting()).toEqual([expect.stringContaining(says)])
    edit(service, "{ ...membership, roles: [...membership.roles, 'accounts.owner'] }", 'membership')
    edit(service, 'return membership ? membership : null', 'return membership ?? null')
    expect(await waiting()).toEqual([])
    edit(service, 'Good morning', 'Good evening')
    expect(await waiting()).toEqual([])

    for (const undo of [called, imported, written]) undo()
    // What it calls counts, in the file where that is, and `session` may be a constant or come with its whole module.
    writeFileSync(join(root, 'modules/accounts/services/ranks.ts'), 'export const ranked = (roles: string[]) => roles\nexport const unrelated = 1\n')
    const helped = edit(service, 'return membership ?? null', 'return membership ? { ...membership, roles: ranked(membership.roles) } : null')
    const helper = edit(service, /^/, "import { ranked } from './ranks'\n")
    const app = readFileSync(join(root, 'app.ts'), 'utf8')
    for (const [from, option, before] of [
      ['{ currentMembership }', 'session: { current: currentMembership }', ''],
      ['{ currentMembership }', 'session', 'const session = { current: currentMembership }\n'],
      ['* as accounts', 'session: { current: accounts.currentMembership }', ''],
    ] as const) {
      writeFileSync(join(root, 'app.ts'), app.replace('import { currentMembership } from', `import ${from} from`).replace('session: { current: currentMembership }', option).replace('// Application-level', `${before}// Application-level`))
      expect((await person('y', 'approve')).exitCode).toBe(0)
      expect(await waiting()).toEqual([])
      const owner = edit('modules/accounts/services/ranks.ts', '=> roles', "=> [...roles, 'accounts.owner']")
      expect(await waiting()).toEqual([expect.stringContaining(says)])
      owner()
      const other = edit('modules/accounts/services/ranks.ts', 'unrelated = 1', 'unrelated = 2')
      expect(await waiting()).toEqual([])
      other()
    }
    writeFileSync(join(root, 'app.ts'), app)
    helper()
    helped()
    rmSync(join(root, 'modules/accounts/services/ranks.ts'))

    const without = edit('app.ts', '  session: { current: currentMembership },\n', '')
    expect(await waiting()).toEqual([expect.stringContaining('`session` in app.ts was removed')])
    without()
    expect((await person('y', 'approve')).exitCode).toBe(0)
    expect(await waiting()).toEqual([])
  }, 60_000)

  test('a key that enters more places waits, in a service too', async () => {
    const service = 'modules/accounts/services/keys.ts'
    writeFileSync(join(root, service), "import { apiKeyBearer } from '@fellowframework/core'\n\nexport const partnerKeys = apiKeyBearer({ prefix: 'part_', permissionsOnly: true })\n")
    expect(await waiting()).toEqual([expect.stringContaining(`sign-in code is new: partnerKeys in ${service}`)])
    expect((await person('y', 'approve')).exitCode).toBe(0)
    edit(service, ', permissionsOnly: true', '')
    expect(await waiting()).toEqual([expect.stringContaining(`sign-in code changed: partnerKeys in ${service}`)])
    rmSync(join(root, service))
    expect((await person('y', 'approve')).exitCode).toBe(0)
  }, 60_000)

  test('a new public route and a new role wait; a route with a permission does not', async () => {
    await fellow('make:module', 'notes', '--description', 'Notes.')
    await fellow('make:route', 'notes.note.list', '--method', 'GET', '--path', '/api/notes')
    expect(await waiting()).toEqual([])
    const route = 'modules/notes/routes/note.list.ts'
    const undo = edit(route, /access: \{ permission: '[^']+' \}/, "access: 'public'")
    expect(await waiting()).toEqual([expect.stringContaining('notes.note.list is new and public')])
    undo()
    const role = edit('modules/notes/module.ts', /permissions: \{/, "roles: { 'notes.reader': { description: 'Reads.', permissions: ['notes.note.list'] } },\n  permissions: {")
    expect(await waiting()).toEqual([expect.stringContaining('role notes.reader is new and gets notes.note.list')])
    role()
    mkdirSync(join(root, 'modules/notes/channels'))
    writeFileSync(join(root, 'modules/notes/channels/board.ts'), "import { defineChannel } from '@fellowframework/core'\nexport default defineChannel({ name: 'notes.board' })\n")
    expect(await waiting()).toEqual([])
    edit('modules/notes/channels/board.ts', "name: 'notes.board'", "name: 'notes.board', access: 'public', authorize: () => true")
    expect(await waiting()).toEqual([expect.stringContaining('channel notes.board is new and public')])
    rmSync(join(root, 'modules/notes'), { recursive: true, force: true })
  }, 60_000)

  test('the build finishes, and keeps nothing that a person did not approve', async () => {
    await fellow('types')
    const undo = edit('app.ts', 'opsDashboard: true,', "opsDashboard: { access: 'public' } as never,")
    const refused = await fellow('build', '--profile', 'production')
    expect(refused.exitCode).toBe(1)
    expect(refused.result.data).toMatchObject({ builds: true })
    expect(refused.result.diagnostics).toMatchObject([{ id: 'FW-APPROVAL-001', severity: 'error', file: 'app.ts' }])
    expect(existsSync(join(root, '.output'))).toBe(false)
    undo()
    expect((await fellow('build', '--profile', 'production')).exitCode).toBe(0)
    expect(existsSync(join(root, '.output/server/index.mjs'))).toBe(true)
  }, 120_000)

  test('the file is worth what a person approved, and a build without it refuses', async () => {
    const [access, approvals] = [readAccess(root)!, readApprovals(root)]
    const wide = { ...access, entries: { ...access.entries, 'accounts.me.show': 'public' } }
    writeAccess(root, wide)
    // The code is what was approved: an edited file neither gives nor takes.
    expect(await waiting()).toEqual([])
    const undo = edit('modules/accounts/routes/me.ts', /access: 'authenticated'/, "access: 'public'")
    expect(await waiting()).toEqual([expect.stringContaining('.fellow/access.json is not the one')])
    writeAccess(root, access)
    expect(await waiting()).toEqual([expect.stringContaining('accounts.me.show answered to authenticated')])
    rmSync(join(root, ACCESS_FILE))
    expect(await waiting()).toEqual([expect.stringContaining('.fellow/access.json is missing')])
    undo()
    rmSync(join(root, '.fellow/approvals.json'))
    expect(await waiting()).toEqual([expect.stringContaining('nobody approved it yet')])
    writeAccess(root, access)
    recordApproval(root, approvals[0]!)
    // Two branches approved something, and git left the marks of the merge: nothing counts as approved, and nobody writes over it.
    const conflict = `<<<<<<< HEAD\n${JSON.stringify(approvals)}\n=======\n[]\n>>>>>>> other\n`
    writeFileSync(join(root, '.fellow/approvals.json'), conflict)
    expect(await waiting()).toEqual([expect.stringMatching(/\.fellow\/approvals\.json cannot be read \(.+\)\. If git left the marks of a merge in it, keep the entries of both sides/)])
    const refused = await fellow('approvals')
    expect(refused.exitCode).toBe(1)
    expect(refused.result.diagnostics).toMatchObject([{ id: 'FW-ERR-approvals.unreadable' }])
    expect(readFileSync(join(root, '.fellow/approvals.json'), 'utf8')).toBe(conflict)
    writeFileSync(join(root, '.fellow/approvals.json'), JSON.stringify(approvals))
  }, 60_000)

  test('an application that does not ask for the lock has it after the first approval, and none before', async () => {
    const undo = edit('app.ts', /  approvals: \[[^\]]+\],\n/, '')
    rmSync(join(root, '.fellow/approvals.json'))
    rmSync(join(root, ACCESS_FILE))
    expect(declaredApprovals(root).has('auth.change')).toBe(false)
    expect(await waiting()).toEqual([])
    expect((await person('y', 'approve', 'auth.change', 'access')).exitCode).toBe(0)
    const open = edit('modules/accounts/routes/me.ts', /access: 'authenticated'/, "access: 'public'")
    expect(await waiting()).toEqual([expect.stringContaining('accounts.me.show answered to authenticated')])
    open()
    undo()
    // Asking for it in app.ts is itself a change of an access option.
    expect(await waiting()).toEqual([expect.stringContaining('`approvals` in app.ts is new')])
  }, 60_000)

  test('a task waits for the same approval, once', async () => {
    mkdirSync(join(root, '.fellow'), { recursive: true })
    await person('y', 'approve')
    const { result } = await fellow('task:new', 'open the profile', '--module', 'accounts', '--test', 'accounts.me.show')
    const id = result.data.id ?? result.data.task
    const undo = edit('modules/accounts/routes/me.ts', /access: 'authenticated'/, "access: 'public'")
    const pending = (await fellow('approvals', '--pending')).result.data.pending
    expect(pending).toMatchObject([{ action: 'auth.change', target: 'access' }])
    const evidence = (await fellow('task:evidence', String(id), '--no-tests', '--no-types')).result.data
    expect(evidence.approvals).toMatchObject([{ action: 'auth.change', target: 'access', approved: false }])
    await person('y', 'approve')
    expect((await fellow('approvals', '--pending')).result.data.pending).toEqual([])
    const after = (await fellow('task:evidence', String(id), '--no-tests', '--no-types')).result.data
    expect(after.approvals).toMatchObject([{ action: 'auth.change', target: 'access', approved: true }])
    undo()
  }, 60_000)
})
