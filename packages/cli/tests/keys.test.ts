import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { apiKeyBearer, closeDb, getPool } from '@fellowframework/core'
import { approverName } from '../src/agent/approvals'
import { nearestName, shellQuote } from '../src/names'
import { inTerminal, withoutTerminal } from './terminal'

const base = join(import.meta.dir, `.tmp-keys-${process.pid}`)
const dir = join(base, 'app')
const env = { ...process.env, FELLOW_NO_LOG: '1' }
const fellow = (...args: string[]) => withoutTerminal(dir, env, ...args)

beforeAll(async () => {
  expect((await withoutTerminal(import.meta.dir, env, 'new', 'keys', '--template', 'api', '--workspace', '--dir', dir)).exitCode).toBe(0)
  symlinkSync(join(import.meta.dir, '../../../examples/records/node_modules'), join(dir, 'node_modules'), 'dir')
}, 30_000)
afterAll(() => rmSync(base, { recursive: true, force: true }))

test('a name that does not exist is answered with the one that does', async () => {
  expect([nearestName('acounts', ['accounts', 'billing']), nearestName('tax', ['task', 'fax']), nearestName('note', ['note', 'vote']), nearestName('x', [])]).toEqual(['accounts', 'fax', 'vote', undefined])
  const message = async (...args: string[]) => (await fellow(...args)).result.diagnostics[0]!.message
  expect(await message('apikey:creat')).toContain('Did you mean `fellow apikey:create`?')
  expect(await message('apikey:delete')).toContain('`apikey:` has: create, list, revoke, rotate.')
  const create = ['apikey:create', 'partner', '--tenant', 'nobody']
  expect(await message(...create)).toBe('Missing --permission or --role: a key may do only what it is given.')
  expect(await message(...create, '--permission', 'health.whoami.reed')).toContain('Did you mean "health.whoami.read"? They are: fellow.ops.view, health.whoami.read.')
  expect(await message(...create, '--role', 'health.reader')).toBe('No module declares the role "health.reader". No module has a role yet.')
  expect(await message(...create, '--permission', '*')).toContain('Name permissions, all the ones of a module (`records.*`) or a role.')
  expect(await message(...create, '--permission', 'health.*', '--expires', 'soon')).toContain('such as 12h or 90d')
  expect(await message(...create, '--permission', 'health.*', '--expires', '2020-01-01')).toContain('in the past')
})

test('an argument reaches the shell as it is', () => {
  for (const value of ['ci', 'City of X', "apikey:create 'City of X' --tenant acme", `it's "$HOME"`]) {
    expect(Bun.spawnSync(['bash', '-c', `printf %s ${shellQuote(value)}`]).stdout.toString()).toBe(value)
  }
})

describe.skipIf(!process.env.DATABASE_URL)('API keys from the terminal', () => {
  const slug = `keys-${process.pid}`
  const enters = async (secret: string) => (await apiKeyBearer({ permissionsOnly: true })(secret, new Request('http://localhost'))) !== null
  const keys = async (...more: string[]) => (await fellow('apikey:list', '--tenant', slug, ...more)).result.data.keys as { id: string; name: string; prefix: string; createdBy: string; revokedAt: string | null }[]
  const create = (...args: string[]) => fellow('apikey:create', ...args, '--tenant', slug)
  let secret = ''

  beforeAll(async () => {
    expect((await fellow('migrate')).exitCode).toBe(0)
    expect((await fellow('tenant:create', slug, '--name', 'Keys')).exitCode).toBe(0)
  }, 30_000)
  afterAll(() => closeDb())

  test('a key is shown once, with a request to try, and enters', async () => {
    const created = await create('City of X', '--permission', 'health.whoami.read', '--expires', '90d')
    expect(created).toMatchObject({ exitCode: 0, result: { diagnostics: [], data: { key: { name: 'City of X', permissions: ['health.whoami.read'], createdBy: `cli:${approverName(dir)}` } } } })
    secret = created.result.data.secret
    expect(created.result.data.example).toBe(`curl -H "Authorization: Bearer ${secret}" http://localhost:3000/api/whoami`)
    expect(Date.parse(created.result.data.key.expiresAt) - Date.now()).toBeWithin(89 * 86_400_000, 90 * 86_400_000 + 1)
    expect(await enters(secret)).toBe(true)
    const { stdout } = Bun.spawnSync([process.execPath, join(import.meta.dir, '../src/bin.ts'), 'apikey:list', '--tenant', slug, '--cwd', dir], { env })
    expect(stdout.toString()).toContain(secret.slice(0, 15))
    expect(stdout.toString()).not.toContain(secret.slice(0, 20))
  })

  test('a new one takes its place, and the old one stops', async () => {
    const [old] = await keys()
    const rotated = await fellow('apikey:rotate', old!.prefix, '--tenant', slug)
    expect(rotated).toMatchObject({ exitCode: 0, result: { data: { key: { name: 'City of X', permissions: ['health.whoami.read'], expiresAt: expect.any(String) } } } })
    expect([await enters(secret), await enters(rotated.result.data.secret)]).toEqual([false, true])

    // Whoever found a key somewhere has it whole. What comes back never does.
    const revoked = await fellow('apikey:revoke', rotated.result.data.secret, '--tenant', slug)
    expect(revoked).toMatchObject({ exitCode: 0, result: { data: { name: 'City of X', revoked: true } } })
    expect(JSON.stringify(revoked.result)).not.toContain(rotated.result.data.secret)
    expect(await enters(rotated.result.data.secret)).toBe(false)
    expect([(await keys()).length, (await keys('--all')).length]).toEqual([0, 2])
    expect((await fellow('apikey:revoke', rotated.result.data.secret, '--tenant', slug)).exitCode).toBe(2)
  })

  test('a key that expired is not replaced by another that has expired too', async () => {
    const { key } = (await create('old', '--permission', 'health.whoami.read', '--expires', '1h')).result.data
    await getPool()`update fellow_api_keys set expires_at = now() - interval '1 day' where id = ${key.id}`
    const refused = await fellow('apikey:rotate', key.id, '--tenant', slug)
    expect(refused).toMatchObject({ exitCode: 2, result: { diagnostics: [{ message: expect.stringContaining('Say when the new one stops: --expires 90d.') }] } })
    const rotated = await fellow('apikey:rotate', key.id, '--tenant', slug, '--expires', '30d')
    expect(await enters(rotated.result.data.secret)).toBe(true)
    expect((await fellow('apikey:revoke', rotated.result.data.key.id, '--tenant', slug)).exitCode).toBe(0)
  })

  test('in production it takes a person, in a terminal or beforehand for one time', async () => {
    const production = { ...env, FELLOW_ENV: 'production' }
    const args = ['apikey:create', 'City of X', '--tenant', slug, '--permission', 'health.whoami.read']
    const command = `apikey:create 'City of X' --tenant ${slug} --permission health.whoami.read`
    const alone = await withoutTerminal(dir, production, ...args)
    expect(alone).toMatchObject({ exitCode: 1, result: { diagnostics: [{ id: 'FW-APPROVAL-001' }] } })
    expect(alone.result.diagnostics[0]!.suggestion).toContain(`\`fellow approve secrets "${command}"\``)
    expect(await inTerminal(dir, production, 'n', ...args)).toMatchObject({ exitCode: 1, screen: expect.stringContaining('Nothing was changed.') })
    expect(await keys()).toEqual([])

    expect((await inTerminal(dir, production, 'y', 'approve', 'secrets', command)).exitCode).toBe(0)
    // Another permission is another command, and the approval is for one time.
    expect((await withoutTerminal(dir, production, ...args, '--role', 'health.reader')).exitCode).toBe(2)
    expect((await withoutTerminal(dir, production, ...args.slice(0, -1), 'health.*')).exitCode).toBe(1)
    const created = await withoutTerminal(dir, production, ...args)
    expect(created).toMatchObject({ exitCode: 0, result: { data: { secret: expect.stringMatching(/^flw_live_/) } } })
    expect(created.result.data.example).toBeUndefined()
    expect((await withoutTerminal(dir, production, ...args)).exitCode).toBe(1)
  }, 30_000)

  test('what will refuse the key is said when it is made', async () => {
    const app = readFileSync(join(dir, 'app.ts'), 'utf8')
    writeFileSync(join(dir, 'app.ts'), app.replace(/^ {2}bearer: .*\n/m, ''))
    expect(await create('nobody', '--permission', 'health.whoami.read')).toMatchObject({ exitCode: 0, result: { diagnostics: [{ id: 'FW-KEY-001', severity: 'warning' }] } })

    writeFileSync(join(dir, 'app.ts'), app.replace('atomicAudit: true,', 'atomicAudit: true, moduleActivation: true,'))
    mkdirSync(join(dir, 'modules/notes'))
    writeFileSync(join(dir, 'modules/notes/module.ts'), "import { defineModule } from '@fellowframework/core'\nexport default defineModule({ id: 'notes', version: '0.1.0', fellow: '>=1.0.0-alpha.0', permissions: { 'notes.note.read': 'Read' }, roles: { 'notes.reader': { description: 'Reads', permissions: ['notes.note.read'] } } })\n")
    expect(await create('sleeping', '--role', 'notes.reader')).toMatchObject({ exitCode: 0, result: { diagnostics: [{ id: 'FW-KEY-002', message: `The module "notes" is not active for ${slug}: its routes refuse this key.` }] } })
    // `health` is a core module: it is on for everybody.
    expect((await create('awake', '--permission', 'health.*')).result).toMatchObject({ diagnostics: [], data: { example: expect.stringContaining('/api/whoami') } })
    writeFileSync(join(dir, 'app.ts'), app)
  }, 30_000)
})
