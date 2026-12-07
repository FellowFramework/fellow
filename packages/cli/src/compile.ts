import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { FellowError } from '@fellowframework/core'

/** The first line of a Nitro server entry: it anchors asset paths to the entry file. */
const NITRO_MAIN = 'globalThis.__nitro_main__ = import.meta.url;'

/**
 * Compiled profile (experimental): turns `.output/` into a single executable with Bun
 * (`bun build --compile`), plus the `public/` assets next to it:
 *
 *   .output/compiled/<name>          executable (includes the Bun runtime)
 *   .output/compiled/public/...      static assets served by the executable
 *
 * Nitro resolves assets relative to its entry, which inside an executable is a virtual path, so the
 * entry is re-anchored to the executable's directory. Unknown Nitro output fails instead of producing
 * a binary that serves no assets.
 */
export async function compileOutput(root: string, name: string, target?: string): Promise<{ executable: string; bytes: number; assets: number }> {
  const output = join(root, '.output')
  const entry = join(output, 'server', 'index.mjs')
  if (!existsSync(entry)) throw new FellowError('build.no_output', 'No .output/server/index.mjs: the production build did not run.')
  const source = readFileSync(entry, 'utf8')
  // Bun's bundler may open the entry with a `// @bun` pragma line; the Nitro marker follows it.
  if (!source.replace(/^\/\/ @bun[^\n]*\n/, '').startsWith(NITRO_MAIN)) {
    throw new FellowError('build.unsupported_output', 'The Nitro server entry has an unexpected shape; the compiled profile supports the Nitro version pinned by Fellow.')
  }
  const anchored = join(output, 'server', 'index.compiled.mjs')
  writeFileSync(anchored, source.replace(NITRO_MAIN, "globalThis.__nitro_main__ = Bun.pathToFileURL(require('node:path').join(require('node:path').dirname(process.execPath), 'server', 'index.mjs')).href;"))
  const out = join(output, 'compiled')
  rmSync(out, { recursive: true, force: true })
  mkdirSync(out, { recursive: true })
  const executable = join(out, name)
  const child = Bun.spawn(['bun', 'build', '--compile', '--minify-syntax', ...(target ? [`--target=${target}`] : []), anchored, '--outfile', executable], { cwd: root, stdout: 'pipe', stderr: 'pipe' })
  const [stderr, code] = await Promise.all([new Response(child.stderr).text(), child.exited])
  rmSync(anchored, { force: true })
  if (code !== 0) throw new FellowError('build.compile_failed', `bun build --compile failed: ${stderr.trim().split('\n').slice(-3).join(' ')}`)
  let assets = 0
  if (existsSync(join(output, 'public'))) {
    cpSync(join(output, 'public'), join(out, 'public'), { recursive: true, filter: (path) => (statSync(path).isFile() && assets++, true) })
  }
  return { executable, bytes: statSync(executable).size, assets }
}
