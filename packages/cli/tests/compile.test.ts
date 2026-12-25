import { afterAll, describe, expect, test } from 'bun:test'
import { mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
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

  test('what is imported on demand stays apart in the executable, and loads when it is asked for', async () => {
    const dir = join(base, 'on-demand')
    mkdirSync(join(dir, '.output/server/_chunks'), { recursive: true })
    writeFileSync(join(dir, '.output/server/_chunks/mail.mjs'), 'export const where = import.meta.url\nexport const send = () => "sent"\n')
    writeFileSync(join(dir, '.output/server/index.mjs'), 'globalThis.__nitro_main__ = import.meta.url; const { where, send } = await import("./_chunks/mail.mjs"); console.log(send(), where === import.meta.url ? "together" : "apart")\n')
    const { executable } = await compileOutput(dir, 'app')
    rmSync(join(dir, '.output/server'), { recursive: true })
    const child = Bun.spawn([executable], { stdout: 'pipe' })
    expect((await new Response(child.stdout).text()).trim()).toBe('sent apart')
  }, 60_000)

  test('the ahead-of-time profile writes .output/aot, still reads .env, takes --trim and refuses a target', async () => {
    const dir = join(base, 'aot')
    mkdirSync(join(dir, '.output/server'), { recursive: true })
    mkdirSync(join(dir, '.output/public'), { recursive: true })
    writeFileSync(join(dir, '.output/public/a.txt'), 'a')
    writeFileSync(join(dir, '.env'), 'FELLOW_AOT_PROBE=from-dotenv\n')
    writeFileSync(join(dir, '.output/server/index.mjs'), 'globalThis.__nitro_main__ = import.meta.url; console.log(globalThis.__nitro_main__, process.env.FELLOW_AOT_PROBE)\n')
    await expect(compileOutput(dir, 'app', { aot: true, target: 'bun-linux-arm64' })).rejects.toMatchObject({ code: 'build.aot_target' })
    for (const trim of [false, true]) {
      const { executable, assets } = await compileOutput(dir, 'app', { aot: true, trim })
      expect(assets).toBe(1)
      const { FELLOW_AOT_PROBE: _, ...env } = process.env
      const child = Bun.spawn([executable], { stdout: 'pipe', cwd: dir, env })
      const [entry, probe] = (await new Response(child.stdout).text()).trim().split(' ')
      expect(entry).toEndWith('/aot/server/index.mjs')
      expect(probe).toBe('from-dotenv')
    }
  }, 120_000)

  test('the tsconfig.json of the application does not reach the compiler: content mappers do not stop the build', async () => {
    const dir = join(base, 'mappers')
    mkdirSync(join(dir, '.output/server'), { recursive: true })
    writeFileSync(join(dir, 'tsconfig.json'), JSON.stringify({ include: ['modules'], contentMappers: [{ package: '@vue/content-mapper', extensions: ['.vue'] }] }))
    writeFileSync(join(dir, '.output/server/index.mjs'), 'globalThis.__nitro_main__ = import.meta.url; console.log("started")\n')
    for (const aot of [true, false]) {
      const { executable } = await compileOutput(dir, 'app', { aot })
      const child = Bun.spawn([executable], { stdout: 'pipe' })
      expect((await new Response(child.stdout).text()).trim()).toBe('started')
    }
    // Nothing of the compilation stays in the production output.
    expect(readdirSync(join(dir, '.output/server'))).toEqual(['index.mjs'])
  }, 120_000)
})
