import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { readApprovals } from '../src/agent/approvals'
import { declaredDeploy } from '../src/deploy-commands'
import { inTerminal, withoutTerminal } from './terminal'

const base = join(import.meta.dir, `.tmp-deploy-${process.pid}`)
const root = join(base, 'app')
const shipped = join(base, 'shipped')
const env = { ...process.env, DATABASE_URL: '', SHIPPED: shipped }
const fellow = (...args: string[]) => withoutTerminal(root, env, ...args)
const person = (answer: 'y' | 'n', ...args: string[]) => inTerminal(root, env, answer, ...args)
const git = (...args: string[]) => Bun.spawnSync(['git', '-c', 'user.name=Ana', '-c', 'user.email=ana@example.org', ...args], { cwd: root }).stdout.toString().trim()
const commit = (message: string) => {
  git('add', '-A')
  git('commit', '-qm', message)
  return git('rev-parse', 'HEAD')
}
const app = (run: string | null) => `import { defineApp } from '@fellowframework/core'\nexport default defineApp({${run ? ` operations: { deploy: { run: '${run}' } } ` : ''}})\n`
const ids = async (...args: string[]) => (await fellow(...args)).result.diagnostics.map((d) => d.id)

afterAll(() => rmSync(base, { recursive: true, force: true }))

describe('fellow deploy', () => {
  beforeAll(() => {
    mkdirSync(join(root, 'modules/notes'), { recursive: true })
    symlinkSync(join(import.meta.dir, '../../../examples/records/node_modules'), join(root, 'node_modules'), 'dir')
    writeFileSync(join(root, '.gitignore'), 'node_modules\n.fellow/logs\n')
    writeFileSync(join(root, 'package.json'), '{"name":"deployed","type":"module"}')
    writeFileSync(join(root, 'modules/notes/module.ts'), "import { defineModule } from '@fellowframework/core'\nexport default defineModule({ id: 'notes', version: '0.1.0', fellow: '>=1.0.0-alpha.0' })\n")
    writeFileSync(join(root, 'modules/notes/public.ts'), 'export {}\n')
    writeFileSync(join(root, 'ship.sh'), 'echo "$FELLOW_DEPLOY_COMMIT $1" >> "$SHIPPED"\n')
    writeFileSync(join(root, 'app.ts'), app(null))
    git('init', '-q')
    commit('Start')
  })

  test('an application says how it is deployed before anything can be approved', async () => {
    const none = await fellow('deploy')
    expect(none.exitCode).toBe(2)
    expect(declaredDeploy(root)).toBeNull()
    writeFileSync(join(root, 'app.ts'), app('sh ship.sh now'))
    expect(declaredDeploy(root)).toBe('sh ship.sh now')
    // What a person would approve is a commit, and this is not in one.
    expect(await ids('deploy')).toEqual(['FW-DEPLOY-001'])
    commit('Say how to deploy')
  })

  test('nobody but a person puts a commit in production', async () => {
    expect(await ids('deploy')).toEqual(['FW-APPROVAL-001'])
    expect((await fellow('deploy', '--check')).exitCode).toBe(1)
    const no = await person('n', 'deploy')
    expect(no).toMatchObject({ exitCode: 1 })
    expect(no.screen).toContain('command: sh ship.sh now')
    expect(existsSync(shipped)).toBe(false)
  })

  test('what a person approved runs, again too, and committing the approval does not ask for another', async () => {
    const head = git('rev-parse', 'HEAD')
    expect(await person('y', 'deploy')).toMatchObject({ exitCode: 0 })
    expect(readFileSync(shipped, 'utf8')).toBe(`${head} now\n`)
    expect(readApprovals(root)).toMatchObject([{ action: 'deploy.production', target: 'production', commit: head }])
    expect((await fellow('deploy')).result.data).toMatchObject({ deployed: true })
    commit('Record the approval')
    expect((await fellow('deploy', '--check')).exitCode).toBe(0)
  })

  test('a new commit needs a new approval, which says what comes with it', async () => {
    mkdirSync(join(root, 'modules/notes/migrations'), { recursive: true })
    writeFileSync(join(root, 'modules/notes/migrations/0001_notes.sql'), 'create table notes_note (id uuid primary key);\n')
    commit('Keep notes')
    expect(await ids('deploy')).toEqual(['FW-APPROVAL-001'])
    const { screen, exitCode } = await person('y', 'approve', 'deploy.production')
    expect(exitCode).toBe(0)
    expect(screen).toMatch(/since the last one \(\w{10}, approved by .+\): 2 commit\(s\)/)
    expect(screen).toContain('Keep notes')
    expect(screen).toContain('migrations it brings: modules/notes/migrations/0001_notes.sql')
    expect((await fellow('deploy', '--check')).exitCode).toBe(0)
  })

  test('another command, a destructive migration or a failure do not pass as approved', async () => {
    writeFileSync(join(root, 'app.ts'), app('sh ship.sh now && exit 7'))
    commit('Fail at the end')
    expect(await ids('deploy', '--check')).toEqual(['FW-APPROVAL-001'])
    const failed = await person('y', 'deploy')
    expect(failed.exitCode).toBe(1)
    expect(failed.screen).toContain('FW-DEPLOY-002')
    expect((await fellow('deploy', '--check')).exitCode).toBe(0)
    writeFileSync(join(root, 'modules/notes/migrations/0002_drop.sql'), 'drop table notes_note;\n')
    commit('Drop the notes')
    const stopped = await fellow('deploy')
    expect(stopped.result.diagnostics).toMatchObject([{ id: 'FW-APPROVAL-001', file: 'modules/notes/migrations/0002_drop.sql' }])
    expect((await person('y', 'deploy')).screen).not.toContain('Deploy it?')
  })
})

describe.skipIf(!process.env.DATABASE_URL)('what a tenant has', () => {
  const dir = join(base, 'tenants')
  const slug = `ask-${process.pid}`
  const production = { ...process.env, FELLOW_ENV: 'production', FELLOW_NO_LOG: '1' }
  const has = async () => (await withoutTerminal(dir, process.env, 'entitlement:list', '--tenant', slug)).result.data.entitlements.map(({ key }: { key: string }) => key)

  beforeAll(async () => {
    mkdirSync(join(dir, 'modules'), { recursive: true })
    symlinkSync(join(import.meta.dir, '../../../examples/records/node_modules'), join(dir, 'node_modules'), 'dir')
    writeFileSync(join(dir, 'package.json'), '{"name":"tenants","type":"module"}')
    writeFileSync(join(dir, 'app.ts'), "import { defineApp } from '@fellowframework/core'\nexport default defineApp({ approvals: ['entitlement.change'] })\n")
    expect((await withoutTerminal(dir, process.env, 'migrate')).exitCode).toBe(0)
    expect((await withoutTerminal(dir, process.env, 'tenant:create', slug, '--name', 'Ask')).exitCode).toBe(0)
  })

  test('development on this computer does not ask', async () => {
    expect((await withoutTerminal(dir, process.env, 'entitlement:grant', 'notes', '--tenant', slug)).exitCode).toBe(0)
    expect(await has()).toEqual(['notes'])
  })

  test('in production it takes a person, in a terminal or beforehand for one time', async () => {
    const revoke = ['entitlement:revoke', 'notes', '--tenant', slug]
    const alone = await withoutTerminal(dir, production, ...revoke)
    expect(alone.exitCode).toBe(1)
    expect(alone.result.diagnostics).toMatchObject([{ id: 'FW-APPROVAL-001', suggestion: expect.stringContaining(`fellow approve entitlement.change "entitlement:revoke notes --tenant ${slug}"`) }])
    expect(await inTerminal(dir, production, 'n', ...revoke)).toMatchObject({ exitCode: 1, screen: expect.stringContaining('Nothing was changed.') })
    expect(await has()).toEqual(['notes'])
    expect((await inTerminal(dir, production, 'y', ...revoke)).exitCode).toBe(0)
    expect(await has()).toEqual([])

    expect((await inTerminal(dir, production, 'y', 'approve', 'entitlement.change', `entitlement:grant notes --tenant ${slug}`)).exitCode).toBe(0)
    expect((await withoutTerminal(dir, production, 'entitlement:grant', 'other', '--tenant', slug)).exitCode).toBe(1)
    expect((await withoutTerminal(dir, production, 'entitlement:grant', 'notes', '--tenant', slug)).exitCode).toBe(0)
    expect(await has()).toEqual(['notes'])
    expect((await withoutTerminal(dir, production, 'entitlement:grant', 'notes', '--tenant', slug)).exitCode).toBe(1)
  }, 30_000)

  test('exporting a tenant and uninstalling a module are refused without an approval', async () => {
    const exported = await withoutTerminal(dir, process.env, 'tenant:export', slug, '--out', join(dir, 'export.json'))
    expect(exported.result.diagnostics).toMatchObject([{ id: 'FW-APPROVAL-001' }])
    expect(existsSync(join(dir, 'export.json'))).toBe(false)
    const removed = await withoutTerminal(dir, process.env, 'module:uninstall', 'nothing')
    expect(removed.result.diagnostics).toMatchObject([{ id: 'FW-APPROVAL-001' }])
  })
})
