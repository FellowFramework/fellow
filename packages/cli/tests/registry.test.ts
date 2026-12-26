import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { createPublicKey } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { FELLOW_MANIFEST } from '@fellowframework/core/manifest'
import { recordApproval, fileDigest } from '../src/agent/approvals'
import { TYPESCRIPT_RANGE, VUE_MAPPER } from '../src/agent/types'
import { FELLOW_VERSION } from '@fellowframework/core'
import { FELLOW_RANGE } from '../src/generators'
import { keyFingerprint } from '../src/packages'
import { readIndex, resolveVersion, serveRegistry } from '../src/registry'

// Scratch apps inside the workspace so `@fellowframework/core` resolves.
const base = join(import.meta.dir, `.tmp-reg-${process.pid}`)
const publisher = join(base, 'publisher')
const consumer = join(base, 'consumer')
const registryDir = join(base, 'registry')
const bin = join(import.meta.dir, '../src/bin.ts')

async function fellow(cwd: string, ...args: string[]) {
  const child = Bun.spawn(['bun', bin, ...args, '--json', '--cwd', cwd], { stdout: 'pipe', stderr: 'pipe', env: { ...process.env, DATABASE_URL: '', FELLOW_NO_LOG: '1' } })
  const stdout = await new Response(child.stdout).text()
  const exitCode = await child.exited
  return { exitCode, result: JSON.parse(stdout) as { ok: boolean; data: any; diagnostics: { id: string; message: string }[] } }
}

function app(dir: string, modules: Record<string, string>) {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'package.json'), `{"name":"scratch-${dir.split('/').pop()}","type":"module"}`)
  writeFileSync(join(dir, 'fellow.json'), JSON.stringify({ registries: { company: '../registry' } }))
  for (const [id, manifest] of Object.entries(modules)) {
    mkdirSync(join(dir, 'modules', id), { recursive: true })
    writeFileSync(join(dir, 'modules', id, 'module.ts'), `import { defineModule } from '@fellowframework/core'\nexport default defineModule(${manifest})\n`)
    writeFileSync(join(dir, 'modules', id, 'public.ts'), 'export {}\n')
  }
}

const billing = (version: string, fellow = '^1.0.0-alpha.0') => `{ id: 'billing', version: '${version}', name: 'Billing', description: 'Invoices and payments.', fellow: '${fellow}' }`

/** A person approves the publication (the CLI refuses to do it non-interactively). */
function approve(path: string) {
  recordApproval(publisher, { action: 'module.publish', target: path, digest: fileDigest(publisher, path)!, approvedBy: 'test', approvedAt: new Date().toISOString() })
}

async function packAndPublish(version: string) {
  writeFileSync(join(publisher, 'modules/billing/module.ts'), `import { defineModule } from '@fellowframework/core'\nexport default defineModule(${billing(version)})\n`)
  const packed = await fellow(publisher, 'module:pack', 'billing', '--sign', '.fellow/keys/publisher.key.pem', '--out', 'dist')
  expect(packed.result.diagnostics).toEqual([])
  const path = `dist/billing-${version}.tgz`
  approve(path)
  return fellow(publisher, 'module:publish', path, '--registry', 'company')
}

beforeAll(async () => {
  app(publisher, { billing: billing('1.0.0') })
  app(consumer, {})
  expect((await fellow(publisher, 'registry:init', '../registry', '--name', 'company')).exitCode).toBe(0)
  expect((await fellow(publisher, 'module:keygen')).exitCode).toBe(0)
})
afterAll(() => rmSync(base, { recursive: true, force: true }))

describe('module registry', () => {
  test('publishing needs a signed package, a human approval and a new version', async () => {
    const unsigned = await fellow(publisher, 'module:pack', 'billing', '--out', 'unsigned')
    expect(unsigned.exitCode).toBe(0)
    expect((await fellow(publisher, 'module:publish', 'unsigned/billing-1.0.0.tgz', '--registry', 'company')).result.diagnostics[0]!.id).toBe('FW-ERR-package.unsigned')

    const packed = await fellow(publisher, 'module:pack', 'billing', '--sign', '.fellow/keys/publisher.key.pem', '--out', 'dist')
    expect(packed.result.data.signed).toBe(true)
    const refused = await fellow(publisher, 'module:publish', 'dist/billing-1.0.0.tgz', '--registry', 'company')
    expect(refused.exitCode).toBe(1)
    expect(refused.result.diagnostics[0]!.id).toBe('FW-APPROVAL-001')

    approve('dist/billing-1.0.0.tgz')
    const published = await fellow(publisher, 'module:publish', 'dist/billing-1.0.0.tgz', '--registry', 'company')
    expect(published.exitCode).toBe(0)
    expect(published.result.data).toMatchObject({ module: 'billing', version: '1.0.0', file: 'packages/billing/billing-1.0.0.tgz' })
    expect(published.result.data.provenance.builder).toStartWith('fellow ')

    const again = await fellow(publisher, 'module:publish', 'dist/billing-1.0.0.tgz', '--registry', 'company')
    expect(again.result.diagnostics[0]!.id).toBe('FW-ERR-registry.version_exists')
  })

  test('the catalog lists compatible modules with their publisher', async () => {
    const { result } = await fellow(consumer, 'catalog')
    expect(result.data.modules).toEqual([expect.objectContaining({ id: 'billing', latest: '1.0.0', description: 'Invoices and payments.', installed: null })])
    expect((await fellow(consumer, 'catalog', 'nothing-like-this')).result.data.modules).toEqual([])
  })

  test('installing refuses untrusted publishers, then verifies, installs and locks', async () => {
    const untrusted = await fellow(consumer, 'module:install', 'billing')
    expect(untrusted.exitCode).toBe(1)
    expect(untrusted.result.diagnostics[0]!.message).toContain('registry:trust')

    // A person decides to trust the publisher (registry:trust is interactive).
    mkdirSync(join(consumer, '.fellow/trust'), { recursive: true })
    copyFileSync(join(publisher, '.fellow/keys/publisher.pub.pem'), join(consumer, '.fellow/trust/publisher.pem'))
    const installed = await fellow(consumer, 'module:install', 'billing@^1')
    expect(installed.exitCode).toBe(0)
    expect(existsSync(join(consumer, 'modules/billing/module.ts'))).toBe(true)
    const lock = JSON.parse(readFileSync(join(consumer, 'fellow.lock.json'), 'utf8'))
    expect(lock.modules.billing).toMatchObject({ version: '1.0.0', registry: 'company' })
    expect((await fellow(consumer, 'module:install', 'billing')).result.data.unchanged).toBe(true)
  })

  test('new versions: outdated, upgrade, yank; incompatible framework ranges are never picked', async () => {
    expect((await packAndPublish('1.1.0')).exitCode).toBe(0)
    // A version built for a future Fellow (pack refuses incompatible modules here, so it is added to the index directly).
    const indexFile = join(registryDir, 'index.json')
    const raw = JSON.parse(readFileSync(indexFile, 'utf8'))
    raw.modules.billing.versions['2.0.0'] = { ...raw.modules.billing.versions['1.1.0'], fellow: '^9.0.0', file: 'packages/billing/billing-2.0.0.tgz' }
    writeFileSync(indexFile, JSON.stringify(raw))
    const outdated = await fellow(consumer, 'module:outdated')
    expect(outdated.result.data.outdated).toEqual([expect.objectContaining({ module: 'billing', installed: '1.0.0', available: '1.1.0' })])

    expect((await fellow(consumer, 'module:install', 'billing')).exitCode).toBe(2) // needs --upgrade
    expect((await fellow(consumer, 'module:install', 'billing', '--upgrade')).result.data).toMatchObject({ version: '1.1.0', replaced: '1.0.0' })
    expect((await fellow(consumer, 'module:install', 'billing@^2')).result.diagnostics[0]!.message).toContain('supports Fellow')

    expect((await fellow(publisher, 'module:yank', 'billing@1.1.0', '--reason', 'broken migration', '--registry', 'company')).exitCode).toBe(0)
    const index = await readIndex({ name: 'company', location: registryDir })
    expect(resolveVersion(index, 'billing').version).toBe('1.0.0')
    const warned = await fellow(consumer, 'module:outdated')
    expect(warned.result.diagnostics.map((d) => d.id)).toContain('FW-REG-003')
  })

  test('a package altered in the registry is refused (integrity)', async () => {
    const fresh = join(base, 'fresh')
    app(fresh, {})
    mkdirSync(join(fresh, '.fellow/trust'), { recursive: true })
    copyFileSync(join(publisher, '.fellow/keys/publisher.pub.pem'), join(fresh, '.fellow/trust/publisher.pem'))
    const file = join(registryDir, 'packages/billing/billing-1.0.0.tgz')
    const original = readFileSync(file)
    writeFileSync(file, Buffer.concat([original, Buffer.from('x')]))
    const result = await fellow(fresh, 'module:install', 'billing@1.0.0')
    writeFileSync(file, original)
    expect(result.exitCode).toBe(1)
    expect(result.result.diagnostics[0]!.id).toBe('FW-REG-002')
    expect(existsSync(join(fresh, 'modules/billing'))).toBe(false)
  })

  test('HTTP registries: token-protected, read-only, same verification', async () => {
    const server = serveRegistry(registryDir, { port: 0, token: 'secret-token' })
    try {
      const url = `http://127.0.0.1:${server.port}`
      const remote = join(base, 'remote')
      app(remote, {})
      writeFileSync(join(remote, 'fellow.json'), JSON.stringify({ registries: { company: { url, tokenEnv: 'TEST_REGISTRY_TOKEN' } } }))
      mkdirSync(join(remote, '.fellow/trust'), { recursive: true })
      copyFileSync(join(publisher, '.fellow/keys/publisher.pub.pem'), join(remote, '.fellow/trust/publisher.pem'))

      expect((await fellow(remote, 'catalog')).result.diagnostics[0]!.id).toBe('FW-ERR-registry.unauthorized')
      process.env.TEST_REGISTRY_TOKEN = 'secret-token'
      const installed = await fellow(remote, 'module:install', 'billing')
      expect(installed.exitCode).toBe(0)
      expect(installed.result.data.version).toBe('1.0.0')
      expect((await fetch(`${url}/../../etc/passwd`, { headers: { authorization: 'Bearer secret-token' } })).status).toBe(404)
      expect((await fetch(`${url}/index.json`, { method: 'PUT', headers: { authorization: 'Bearer secret-token' } })).status).toBe(405)
    } finally {
      delete process.env.TEST_REGISTRY_TOKEN
      server.stop(true)
    }
  })

  test('registry:trust requires an interactive terminal and confirms via [y/N]', async () => {
    const fresh = join(base, 'trust-consumer')
    app(fresh, {})
    const fp = keyFingerprint(createPublicKey(readFileSync(join(publisher, '.fellow/keys/publisher.pub.pem'), 'utf8')))

    const nonInteractive = await fellow(fresh, 'registry:trust', fp)
    expect(nonInteractive.exitCode).toBe(2)
    expect(nonInteractive.result.diagnostics[0]!.id).toBe('FW-APPROVAL-002')

    const runPty = async (reply: string) => {
      const chunks: string[] = []
      let sent = false
      const proc = Bun.spawn(['bun', bin, 'registry:trust', fp, '--cwd', fresh], {
        env: { ...process.env, DATABASE_URL: '', FELLOW_NO_LOG: '1' },
        terminal: {
          cols: 120,
          rows: 30,
          data(term, data) {
            chunks.push(Buffer.from(data).toString('utf8'))
            if (!sent && chunks.join('').includes('Trust this key? [y/N]:')) {
              sent = true
              term.write(reply)
            }
          },
        },
      })
      const exitCode = await proc.exited
      proc.terminal?.close()
      return { exitCode, output: chunks.join('') }
    }

    const declined = await runPty('\n')
    expect(declined.exitCode).toBe(1)
    expect(declined.output).toContain('Trust this key? [y/N]:')
    expect(declined.output).toContain('Not trusted.')
    expect(existsSync(join(fresh, `.fellow/trust/${fp}.pem`))).toBe(false)

    const trusted = await runPty('yes\n')
    expect(trusted.exitCode).toBe(0)
    expect(Bun.stripANSI(trusted.output)).toContain(`Trusted ${fp}`)
    expect(existsSync(join(fresh, `.fellow/trust/${fp}.pem`))).toBe(true)

    const installed = await fellow(fresh, 'module:install', 'billing')
    expect(installed.exitCode).toBe(0)
  })
})

describe('upgrade tools', () => {
  test('upgrade:check finds stale ranges and skills, upgrade rewrites them, vendored modules are left alone', async () => {
    const old = join(base, 'old')
    app(old, { notes: "{ id: 'notes', version: '1.0.0', fellow: '^0.5.0' }" })
    writeFileSync(join(old, 'package.json'), JSON.stringify({ name: 'scratch-old', type: 'module', dependencies: { '@fellowframework/core': '^0.5.0', '@fellowframework/vue': 'workspace:*' }, devDependencies: { nitro: '3.0.261211-rc', typescript: '^5.9.0', '@vue/content-mapper': '4.0.0-alpha.15' }, engines: { bun: '>=1.4.4' } }, null, 2))
    mkdirSync(join(old, '.agents/skills/fellow-fix'), { recursive: true })
    writeFileSync(join(old, '.agents/skills/fellow-fix/SKILL.md'), '---\nname: fellow-fix\nfellow: ^0.5.0\n---\nold\n')

    const check = await fellow(old, 'upgrade:check')
    expect(check.exitCode).toBe(1)
    expect(check.result.data.from).toBe('0.5.0')
    expect(check.result.data.notes.map((n: { version: string }) => n.version)).toEqual(['1.0.0-beta.10', '1.0.0-beta.8', '1.0.0-beta.6', '1.0.0-beta.1', '1.0.0-alpha.8', '1.0.0-alpha.5', '1.0.0-alpha.2', '1.0.0-alpha.1'])
    expect(check.result.data.codemods.map((c: { path: string }) => c.path).sort()).toEqual(['.agents/skills/fellow-fix/SKILL.md', '.mcp.json', 'modules/notes/module.ts', 'package.json'])

    expect((await fellow(old, 'upgrade')).exitCode).toBe(0)
    expect(readFileSync(join(old, 'modules/notes/module.ts'), 'utf8')).toContain(`fellow: '${FELLOW_RANGE}'`)
    const pkg = JSON.parse(readFileSync(join(old, 'package.json'), 'utf8'))
    expect(pkg.dependencies).toEqual({ '@fellowframework/core': FELLOW_RANGE, '@fellowframework/vue': 'workspace:*' })
    // An older TypeScript is raised to the native compiler; 7.1 or newer is left as it is. Nitro goes to the tested version.
    // The reader of `.vue` files too: it only works with the compiler it was made for.
    expect(pkg.devDependencies).toEqual({ nitro: FELLOW_MANIFEST.requirements.nitro, typescript: TYPESCRIPT_RANGE, '@vue/content-mapper': VUE_MAPPER.version })
    // The minimum Bun of the application follows the framework's.
    expect(pkg.engines).toEqual({ bun: '>=1.5.0' })
    expect((await fellow(old, 'upgrade:check')).exitCode).toBe(0)

    // A module installed from a registry belongs to its publisher: reported, never edited.
    writeFileSync(join(old, 'modules/notes/module.ts'), "import { defineModule } from '@fellowframework/core'\nexport default defineModule({ id: 'notes', version: '1.0.0', fellow: '^0.5.0' })\n")
    writeFileSync(join(old, 'fellow.lock.json'), JSON.stringify({ format: 1, modules: { notes: { version: '1.0.0', integrity: 'x', signer: 'y', registry: 'company', installedAt: '' } } }))
    const vendored = await fellow(old, 'upgrade')
    expect(vendored.exitCode).toBe(1)
    expect(vendored.result.diagnostics.map((d) => d.id)).toContain('FW-UPG-001')
    expect(readFileSync(join(old, 'modules/notes/module.ts'), 'utf8')).toContain("'^0.5.0'")
  })

  test('upgrade never lowers a dependency range newer than the CLI', async () => {
    const ahead = join(base, 'ahead')
    app(ahead, {})
    const deps = { '@fellowframework/core': '^1.0.999', '@fellowframework/build': '1.0.999', '@fellowframework/vue': '^0.5.0', '@fellowframework/ask': '1.0.0-alpha.60', nitro: '3.0.99123100' }
    writeFileSync(join(ahead, 'package.json'), JSON.stringify({ name: 'scratch-ahead', type: 'module', dependencies: deps }, null, 2))
    const check = await fellow(ahead, 'upgrade:check')
    expect(check.result.diagnostics.filter((d: { id: string }) => d.id === 'FW-UPG-003').length).toBe(2)
    expect((await fellow(ahead, 'upgrade')).exitCode).toBe(0)
    const pkg = JSON.parse(readFileSync(join(ahead, 'package.json'), 'utf8'))
    // The older range is still upgraded, and an exact version stays exact; the newer ones, Nitro included, are left as they were.
    expect(pkg.dependencies).toEqual({ ...deps, '@fellowframework/vue': FELLOW_RANGE, '@fellowframework/ask': FELLOW_VERSION })
  })

  test('upgrade updates .fellow/stack.json recorded fellow version to the installed CLI version', async () => {
    const withStack = join(base, 'with-stack')
    app(withStack, {})
    mkdirSync(join(withStack, '.fellow'), { recursive: true })
    writeFileSync(join(withStack, '.fellow/stack.json'), `${JSON.stringify({ fellow: '1.0.0-alpha.18', template: 'saas' }, null, 2)}\n`)

    const check = await fellow(withStack, 'upgrade:check')
    expect(check.exitCode).toBe(1)
    expect(check.result.data.codemods.map((c: { path: string }) => c.path)).toContain('.fellow/stack.json')

    expect((await fellow(withStack, 'upgrade')).exitCode).toBe(0)
    const updated = JSON.parse(readFileSync(join(withStack, '.fellow/stack.json'), 'utf8'))
    expect(updated.fellow).toBe(FELLOW_VERSION)
    expect(updated.template).toBe('saas')
    expect((await fellow(withStack, 'upgrade:check')).exitCode).toBe(0)
  })

  test('upgrade fixes the hooks Fellow wrote and keeps what the project has around them', async () => {
    const guarded = join(base, 'guarded')
    app(guarded, {})
    mkdirSync(join(guarded, '.claude'), { recursive: true })
    const mine = { permissions: { allow: ['Bash(bun test:*)'] }, hooks: { Stop: [{ hooks: [{ type: 'command', command: 'bun fellow hook stop --format claude' }] }], Notification: [{ hooks: [{ type: 'command', command: 'sh ring.sh' }] }] } }
    writeFileSync(join(guarded, '.claude/settings.json'), JSON.stringify(mine, null, 2))
    writeFileSync(join(guarded, '.gitignore'), 'node_modules\n.fellow/*\n!.fellow/approvals.json\n!.fellow/stack.json\nmine.txt\n')
    mkdirSync(join(guarded, '.fellow'), { recursive: true })
    writeFileSync(join(guarded, '.fellow/stack.json'), `${JSON.stringify({ fellow: '1.0.0-beta.5', template: 'saas', assistants: ['claude'] }, null, 2)}\n`)

    expect((await fellow(guarded, 'upgrade')).exitCode).toBe(0)
    const settings = JSON.parse(readFileSync(join(guarded, '.claude/settings.json'), 'utf8'))
    expect(settings.permissions.allow).toEqual(['Bash(bun test:*)'])
    expect(settings.hooks.Notification).toEqual(mine.hooks.Notification)
    expect(settings.hooks.Stop).toEqual([{ hooks: [expect.objectContaining({ command: 'cd "$CLAUDE_PROJECT_DIR" && bun fellow hook stop --format claude' })] }])
    // git keeps the access a person approved, beside the approvals that vouch for it.
    expect(readFileSync(join(guarded, '.gitignore'), 'utf8')).toBe('node_modules\n.fellow/*\n!.fellow/approvals.json\n!.fellow/access.json\n!.fellow/stack.json\nmine.txt\n')
    expect((await fellow(guarded, 'upgrade:check')).exitCode).toBe(0)
  })
})
