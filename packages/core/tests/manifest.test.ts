import { expect, test } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { BUN_MINIMUM, FELLOW_MANIFEST, FELLOW_VERSION, bunIsSupported, explainExitCode, quickstartCommands } from '../src/index'

const packagesDir = join(import.meta.dir, '../..')

test('FELLOW_MANIFEST stays in sync with core version, packages, requirements and validator rules', () => {
  expect(FELLOW_MANIFEST.version).toBe(FELLOW_VERSION)

  const corePkg = JSON.parse(readFileSync(join(packagesDir, 'core/package.json'), 'utf8')) as { version: string; engines: { bun: string } }
  expect(FELLOW_MANIFEST.version).toBe(corePkg.version)
  expect(FELLOW_MANIFEST.requirements.bun).toBe(corePkg.engines.bun)

  const actualPackages = readdirSync(packagesDir)
    .map((dir) => (JSON.parse(readFileSync(join(packagesDir, dir, 'package.json'), 'utf8')) as { name: string }).name)
    .sort()
  expect(FELLOW_MANIFEST.packages.map((entry) => entry.name).sort()).toEqual(actualPackages)

  // What `fellow check` says of an application: the rules of the project, and the ones that follow the code, the linter and the secrets.
  const validatorFiles = [
    ...['validator.ts', 'code-shape.ts', 'system-check.ts', 'operations.ts'].map((file) => join('core/src/project', file)),
    ...['risks.ts', 'props.ts', 'components.ts', 'lint.ts', 'secrets.ts'].map((file) => join('cli/src/agent', file)),
  ].map((file) => readFileSync(join(packagesDir, file), 'utf8')).join('\n')
  const ruleIds = new Set([...validatorFiles.matchAll(/id:\s*'(FW-[A-Z]+-\d{3})'/g)].map((match) => match[1]!))
  ruleIds.add('FW-ROUTE-014') // said by the test of contracts
  expect(FELLOW_MANIFEST.validator.rules).toBe(ruleIds.size)
  expect(readFileSync(join(packagesDir, '..', 'README.md'), 'utf8')).toContain(`**Architecture Validator**: ${ruleIds.size} rules`)
})

test('manifest bundles cleanly for browsers without server code', async () => {
  const result = await Bun.build({ entrypoints: [join(import.meta.dir, '../src/manifest.ts')], target: 'browser' })
  expect(result.success).toBe(true)
  const code = await result.outputs[0]!.text()
  expect(code).toContain(FELLOW_VERSION)
  expect(code).not.toContain('getPool')
})

test('quickstartCommands and explainExitCode derive from the manifest', () => {
  expect(quickstartCommands(FELLOW_MANIFEST, 'web', 'shop')).toMatchObject({
    template: 'web',
    commands: expect.arrayContaining(['bunx @fellowframework/cli@latest new shop --template web', 'cd shop']),
  })
  expect(quickstartCommands(FELLOW_MANIFEST, 'saas', 'studio', 'react')).toMatchObject({
    template: 'saas',
    frontend: 'react',
    commands: expect.arrayContaining(['bunx @fellowframework/cli@latest new studio --template saas --frontend react', 'cd studio']),
  })
  expect(quickstartCommands(FELLOW_MANIFEST, 'react', 'studio')).toMatchObject({
    template: 'web',
    frontend: 'react',
    commands: expect.arrayContaining(['bunx @fellowframework/cli@latest new studio --template web --frontend react']),
  })
  expect(quickstartCommands(FELLOW_MANIFEST, 'vue', 'shop')).toMatchObject({
    template: 'web',
    frontend: 'vue',
    commands: expect.arrayContaining(['bunx @fellowframework/cli@latest new shop --template web --frontend vue']),
  })
  expect(quickstartCommands(FELLOW_MANIFEST, 'api', 'ledger', 'react')).toMatchObject({
    template: 'api',
    commands: expect.arrayContaining(['bunx @fellowframework/cli@latest new ledger --template api']),
  })
  expect(quickstartCommands(FELLOW_MANIFEST, 'unknown', 'Bad Name')).toMatchObject({
    template: 'saas',
    commands: expect.arrayContaining(['bunx @fellowframework/cli@latest new my-app --template saas']),
  })
  expect(explainExitCode(FELLOW_MANIFEST, 3)).toContain('Environment not ready')
  expect(explainExitCode(FELLOW_MANIFEST, 99)).toContain('Defined codes: 0, 1, 2, 3, 70.')
})

test('the minimum Bun is one fact: engines, manifest and the check that refuses an older one', () => {
  expect(FELLOW_MANIFEST.requirements.bun).toBe(`>=${BUN_MINIMUM}`)
  expect(bunIsSupported(Bun.version)).toBe(true)
  expect(bunIsSupported(BUN_MINIMUM)).toBe(true)
  for (const old of ['1.4.5', '1.4.99', '0.9.0', '1.5.0-canary.1'.replace('1.5', '1.4')]) expect(bunIsSupported(old)).toBe(false)
  for (const fine of ['1.5.1', '1.6.0', '2.0.0', '1.6.0-canary.3', '1.5.0-debug']) expect(bunIsSupported(fine)).toBe(true)
})
