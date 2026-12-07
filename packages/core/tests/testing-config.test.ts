import { afterAll, expect, test } from 'bun:test'
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createTestApp } from '../src/testing'

const dir = join(import.meta.dir, `.tmp-testing-config-${process.pid}`)
afterAll(() => {
  delete process.env.FWCFG_MODE
  rmSync(dir, { recursive: true, force: true })
})

test('createTestApp clears cached module configuration, so a test app sees the current environment', async () => {
  mkdirSync(join(dir, 'modules/fwcfg/routes'), { recursive: true })
  symlinkSync(join(import.meta.dir, '../../../examples/records/node_modules'), join(dir, 'node_modules'), 'dir')
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'testing-config', type: 'module' }))
  writeFileSync(join(dir, 'modules/fwcfg/module.ts'), `import { defineModule } from '@fellowframework/core'\nexport default defineModule({ id: 'fwcfg', name: 'Config', version: '0.1.0', fellow: '>=1.0.0-alpha.0' })\n`)
  writeFileSync(join(dir, 'modules/fwcfg/public.ts'), 'export {}\n')
  writeFileSync(
    join(dir, 'modules/fwcfg/config.ts'),
    `import { defineConfig, z } from '@fellowframework/core'\nexport default defineConfig({ module: 'fwcfg', schema: z.object({ FWCFG_MODE: z.string().default('live') }) })\n`,
  )
  writeFileSync(
    join(dir, 'modules/fwcfg/routes/mode.get.ts'),
    `import { defineRoute, z } from '@fellowframework/core'\nimport config from '../config'\nexport default defineRoute({ id: 'fwcfg.mode', method: 'GET', path: '/api/fwcfg/mode', access: 'public', tenant: 'none', output: z.object({ mode: z.string() }), handler: () => ({ mode: config().FWCFG_MODE }) })\n`,
  )

  process.env.FWCFG_MODE = 'first'
  const first = await createTestApp({ root: dir })
  expect((await first.call('fwcfg.mode')).body).toEqual({ mode: 'first' })
  await first.close()

  process.env.FWCFG_MODE = 'second'
  const second = await createTestApp({ root: dir })
  expect((await second.call('fwcfg.mode')).body).toEqual({ mode: 'second' })
  await second.close()
})
