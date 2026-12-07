import { afterAll, describe, expect, test } from 'bun:test'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { compileOutput } from '../src/compile'

const base = join(import.meta.dir, '.tmp-compile')
afterAll(() => rmSync(base, { recursive: true, force: true }))

describe('compiled profile', () => {
  test('refuses a missing build and an unexpected Nitro entry instead of producing a broken executable', async () => {
    mkdirSync(join(base, '.output/server'), { recursive: true })
    await expect(compileOutput(join(base, 'missing'), 'app')).rejects.toMatchObject({ code: 'build.no_output' })
    writeFileSync(join(base, '.output/server/index.mjs'), 'export default {}\n')
    await expect(compileOutput(base, 'app')).rejects.toMatchObject({ code: 'build.unsupported_output' })
  })

  test('accepts a Nitro entry that opens with the `// @bun` pragma', async () => {
    const dir = join(base, 'pragma')
    mkdirSync(join(dir, '.output/server'), { recursive: true })
    writeFileSync(join(dir, '.output/server/index.mjs'), '// @bun\nglobalThis.__nitro_main__ = import.meta.url; console.log(globalThis.__nitro_main__)\n')
    const { executable } = await compileOutput(dir, 'app')
    const child = Bun.spawn([executable], { stdout: 'pipe' })
    expect((await new Response(child.stdout).text()).trim()).toEndWith('/compiled/server/index.mjs')
  }, 60_000)
})
