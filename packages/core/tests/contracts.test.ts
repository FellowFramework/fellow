import { expect, test } from 'bun:test'
import { join } from 'node:path'

// Vue code imports @fellowframework/core/contracts: it must bundle for the browser without server modules.
test('@fellowframework/core/contracts bundles for the browser without server code', async () => {
  const result = await Bun.build({ entrypoints: [join(import.meta.dir, '../src/contracts.ts')], target: 'browser', external: ['zod'] })
  expect(result.logs.filter((log) => log.level === 'error').map((log) => log.message)).toEqual([])
  expect(result.success).toBe(true)
  const code = await result.outputs[0]!.text()
  for (const server of ['getPool', 'AsyncLocalStorage', 'set_config']) expect(code).not.toContain(server)
})
