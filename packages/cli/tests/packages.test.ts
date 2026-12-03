import { afterAll, beforeAll, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { generateSigningKey, installPackage, packModule, trustedKeys, verifyPackage } from '../src/packages'

const work = mkdtempSync(join(tmpdir(), 'fellow-packages-'))
const moduleDir = join(work, 'src', 'billing')
const manifest = { id: 'billing', version: '1.2.0', fellow: '^1.0.0-alpha.0', dependencies: {}, entitlements: ['billing'] }
let keys: ReturnType<typeof generateSigningKey>
let other: ReturnType<typeof generateSigningKey>

beforeAll(() => {
  mkdirSync(join(moduleDir, 'routes'), { recursive: true })
  writeFileSync(join(moduleDir, 'module.ts'), "export default { id: 'billing' }\n")
  writeFileSync(join(moduleDir, 'routes', 'invoices.list.ts'), 'export default 1\n')
  keys = generateSigningKey(join(work, 'keys'), 'publisher')
  other = generateSigningKey(join(work, 'keys'), 'stranger')
})
afterAll(() => rmSync(work, { recursive: true, force: true }))

async function repack(archive: string, mutate: (dir: string) => void): Promise<string> {
  const dir = mkdtempSync(join(work, 'x-'))
  await Bun.spawn(['tar', '-xzf', archive, '-C', dir]).exited
  mutate(dir)
  const out = join(work, `tampered-${Math.random().toString(36).slice(2)}.tgz`)
  await Bun.spawn(['tar', '-czf', out, '-C', dir, '.']).exited
  return out
}

test('a signed package verifies against the trusted key and installs; others are refused', async () => {
  const packed = await packModule(moduleDir, manifest, join(work, 'dist'), keys.privateKey)
  expect(packed).toMatchObject({ files: 2, signed: true })
  expect(packed.integrity).toStartWith('sha512-')

  const trusted = trustedKeys(work, [keys.publicKey])
  const verified = await verifyPackage(packed.archive, trusted)
  expect(verified).toMatchObject({ signed: true, manifest: { module: { id: 'billing', version: '1.2.0' } } })

  const app = join(work, 'app')
  mkdirSync(join(app, 'modules'), { recursive: true })
  expect(installPackage(app, verified)).toEqual({ path: 'modules/billing', replaced: null })
  expect(readFileSync(join(app, 'modules/billing/routes/invoices.list.ts'), 'utf8')).toBe('export default 1\n')
  await expect(verifyPackage(packed.archive, trusted).then((v) => installPackage(app, v))).rejects.toMatchObject({ code: 'package.exists' })
  await expect(verifyPackage(packed.archive, trusted).then((v) => installPackage(app, v, { upgrade: true, currentVersion: '1.2.0' }))).rejects.toMatchObject({ code: 'module.downgrade' })

  await expect(verifyPackage(packed.archive, trustedKeys(work, [other.publicKey]))).rejects.toMatchObject({ code: 'package.untrusted_signature' })
})

test('tampered, unsigned and unsafe packages are rejected', async () => {
  const signed = await packModule(moduleDir, manifest, join(work, 'dist2'), keys.privateKey)
  const trusted = trustedKeys(work, [keys.publicKey])

  const altered = await repack(signed.archive, (dir) => writeFileSync(join(dir, 'module/routes/invoices.list.ts'), 'export default 2\n'))
  await expect(verifyPackage(altered, trusted)).rejects.toMatchObject({ code: 'package.integrity' })

  const extra = await repack(signed.archive, (dir) => writeFileSync(join(dir, 'module/backdoor.ts'), 'x'))
  await expect(verifyPackage(extra, trusted)).rejects.toMatchObject({ code: 'package.integrity' })

  const forged = await repack(signed.archive, (dir) => {
    const json = JSON.parse(readFileSync(join(dir, 'fellow-package.json'), 'utf8'))
    json.module.version = '9.9.9'
    writeFileSync(join(dir, 'fellow-package.json'), JSON.stringify(json))
  })
  await expect(verifyPackage(forged, trusted)).rejects.toMatchObject({ code: 'package.untrusted_signature' })

  const unsigned = await packModule(moduleDir, manifest, join(work, 'dist3'))
  await expect(verifyPackage(unsigned.archive, trusted)).rejects.toMatchObject({ code: 'package.unsigned' })
  expect((await verifyPackage(unsigned.archive, trusted, { allowUnsigned: true })).signed).toBe(false)

  const linked = await repack(unsigned.archive, (dir) => symlinkSync('/etc/passwd', join(dir, 'module/passwd')))
  await expect(verifyPackage(linked, trusted, { allowUnsigned: true })).rejects.toMatchObject({ code: 'package.unsafe_entry' })
})

test('version bumps are classified and compared with contract changes', async () => {
  const { bumpOf, bumpSatisfies, contractDelta } = await import('../src/packages')
  expect([bumpOf('1.2.3', '2.0.0'), bumpOf('1.2.3', '1.3.0'), bumpOf('1.2.3', '1.2.4'), bumpOf('1.2.3', '1.2.3')]).toEqual(['major', 'minor', 'patch', 'none'])
  expect([bumpOf('0.1.0', '0.2.0'), bumpOf('0.1.0', '0.1.1')]).toEqual(['major', 'minor'])
  const before = { route: { 'a.x.list': '1', 'a.x.get': '1' } }
  expect(contractDelta(before, { route: { 'a.x.list': '1' } }).required).toBe('major')
  expect(contractDelta(before, { route: { ...before.route, 'a.x.create': '1' } }).required).toBe('minor')
  expect(contractDelta(before, before).required).toBe('patch')
  expect(bumpSatisfies('minor', 'major')).toBe(false)
})
