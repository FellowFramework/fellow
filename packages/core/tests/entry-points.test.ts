import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

// A circular import breaks in some orders only, and the file a program imports first decides the order. The other tests
// begin with index.ts; an application, a build and the CLI do not.
test('every entry point of the packages loads by itself', async () => {
  const packages = join(import.meta.dir, '../..')
  // `ask` is for the browser, and does not import the core.
  const entries = ['core', 'build', 'vue', 'react', 'astro'].flatMap((name) => {
    const { exports } = JSON.parse(readFileSync(join(packages, name, 'package.json'), 'utf8')) as { exports: Record<string, unknown> }
    return Object.values(exports).flatMap((file) => (typeof file === 'string' && /\.tsx?$/.test(file) ? [join(packages, name, file)] : []))
  })
  expect(entries.length).toBeGreaterThan(15)
  const failures = await Promise.all(
    entries.map(async (entry) => {
      const child = Bun.spawn(['bun', '--no-env-file', '-e', `await import(${JSON.stringify(entry)})`], { stdout: 'ignore', stderr: 'pipe' })
      const [exitCode, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()])
      return exitCode === 0 ? [] : [`${entry}: ${/^\w*Error: .*$/m.exec(stderr)?.[0] ?? stderr}`]
    }),
  )
  expect(failures.flat()).toEqual([])
}, 30_000)
