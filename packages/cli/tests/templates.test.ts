import { afterAll, expect, test } from 'bun:test'
import { existsSync, readFileSync, rmSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'
import { fileDigest, recordApproval } from '../src/agent/approvals'

const base = join(import.meta.dir, `.tmp-tpl-${process.pid}`)
const bin = join(import.meta.dir, '../src/bin.ts')
// A `--workspace` app depends on Fellow through workspace:*. examples/records declares the same dependency set, so
// its installed node_modules stands in for `bun install` (the scaffolded app lives outside the workspace globs).
const installed = join(import.meta.dir, '../../../examples/records/node_modules')

async function fellow(cwd: string | null, ...args: string[]) {
  const child = Bun.spawn(['bun', bin, ...args, '--json', ...(cwd ? ['--cwd', cwd] : [])], { cwd: import.meta.dir, stdout: 'pipe', stderr: 'pipe', env: { ...process.env, DATABASE_URL: '', FELLOW_NO_LOG: '1' } })
  const stdout = await new Response(child.stdout).text()
  const exitCode = await child.exited
  return { exitCode, result: JSON.parse(stdout) as { ok: boolean; data: any; diagnostics: { id: string; message: string }[] } }
}

afterAll(() => rmSync(base, { recursive: true, force: true }))

test('every template scaffolds an application that passes check (rules and types)', async () => {
  expect((await fellow(null, 'new', 'x', '--template', 'nope', '--dir', join(base, 'nope'))).exitCode).toBe(2)
  for (const template of ['web', 'saas', 'module']) {
    const dir = join(base, template)
    const created = await fellow(null, 'new', `demo_${template}`, '--template', template, '--workspace', '--dir', dir)
    expect(created.exitCode).toBe(0)
    expect(existsSync(join(dir, 'src/fellow.gen.ts'))).toBe(true)
    expect(existsSync(join(dir, 'vite.config.ts'))).toBe(false)
    expect(readFileSync(join(dir, 'package.json'), 'utf8')).not.toContain('vite')
    symlinkSync(installed, join(dir, 'node_modules'), 'dir')
    const check = await fellow(dir, 'check')
    expect({ template, diagnostics: check.result.diagnostics }).toEqual({ template, diagnostics: [] })
  }
  // The scaffolded app builds with @fellowframework/build alone (Bun.build + Nitro), no Vite.
  const built = await fellow(join(base, 'web'), 'build')
  expect({ exitCode: built.exitCode, diagnostics: built.result.diagnostics }).toEqual({ exitCode: 0, diagnostics: [] })
  expect(existsSync(join(base, 'web/.output/server/index.mjs'))).toBe(true)
  expect(readFileSync(join(base, 'web/.fellow/shell.html'), 'utf8')).toMatch(/\/_fellow\/main-\w+\.js/)
  expect(existsSync(join(base, 'saas/modules/accounts/module.ts'))).toBe(true)
  expect(readFileSync(join(base, 'saas/app.ts'), 'utf8')).toContain('moduleActivation: true')
}, 180_000)

test('module template: an external developer builds, checks, signs and publishes a module', async () => {
  const dir = join(base, 'module')
  expect((await fellow(dir, 'make:resource', 'demo_module.item', '--fields', 'title:string')).exitCode).toBe(0)
  expect((await fellow(dir, 'fix')).exitCode).toBe(0)
  expect((await fellow(dir, 'check')).result.diagnostics.filter((d) => !d.id.startsWith('FW-TEST'))).toEqual([])
  expect((await fellow(dir, 'registry:init', 'registry', '--name', 'local')).exitCode).toBe(0)
  expect((await fellow(dir, 'module:keygen')).exitCode).toBe(0)
  const packed = await fellow(dir, 'module:pack', 'demo_module', '--sign', '.fellow/keys/publisher.key.pem')
  expect(packed.result.data.signed).toBe(true)
  const path = 'dist/modules/demo_module-0.1.0.tgz'
  recordApproval(dir, { action: 'module.publish', target: path, digest: fileDigest(dir, path)!, approvedBy: 'test', approvedAt: new Date().toISOString() })
  const published = await fellow(dir, 'module:publish', path, '--registry', 'local')
  expect(published.exitCode).toBe(0)
  const catalog = await fellow(dir, 'catalog')
  expect(catalog.result.data.modules).toEqual([expect.objectContaining({ id: 'demo_module', latest: '0.1.0', installed: '0.1.0' })])
}, 60_000)
