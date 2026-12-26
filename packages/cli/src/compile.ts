import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { FellowError, STACK_MAPS_FILE } from '@fellowframework/core'

/** The first line of a Nitro server entry: it anchors asset paths to the entry file. */
const NITRO_MAIN = 'globalThis.__nitro_main__ = import.meta.url;'

export interface CompileOptions {
  /** Executable target (`bun-linux-arm64`). Not available ahead of time: that compiler builds for its own platform. */
  target?: string
  /** Compile to machine code at build time (`bun build --compile --aot`, experimental in Bun 1.5). */
  aot?: boolean
  /** Remove the Bun and Node.js APIs the application never calls (`--trim`, experimental in Bun 1.5). */
  trim?: boolean
}

/**
 * Compiled and ahead-of-time profiles (experimental): turn `.output/` into a single executable with Bun
 * (`bun build --compile`, with `--aot` for machine code), plus the `public/` assets next to it:
 *
 *   .output/compiled/<name>          executable (includes the Bun runtime); `.output/aot/<name>` ahead of time
 *   .output/compiled/public/...      static assets served by the executable
 *
 * The ahead-of-time executable keeps reading `.env`, like the other profiles (Bun turns that off under `--aot`).
 *
 * Nitro resolves assets relative to its entry, which inside an executable is a virtual path, so the
 * entry is re-anchored to the executable's directory. Unknown Nitro output fails instead of producing
 * a binary that serves no assets.
 */
export async function compileOutput(root: string, name: string, options: CompileOptions = {}): Promise<{ executable: string; bytes: number; assets: number }> {
  const { target, aot = false, trim = false } = options
  if (aot && target) throw new FellowError('build.aot_target', 'The ahead-of-time profile builds only for the platform it runs on: drop --target, or use --profile compiled.')
  const output = join(root, '.output')
  const entry = join(output, 'server', 'index.mjs')
  if (!existsSync(entry)) throw new FellowError('build.no_output', 'No .output/server/index.mjs: the production build did not run.')
  const source = readFileSync(entry, 'utf8')
  // Bun's bundler may open the entry with a `// @bun` pragma line; the Nitro marker follows it.
  if (!source.replace(/^\/\/ @bun[^\n]*\n/, '').startsWith(NITRO_MAIN)) {
    throw new FellowError('build.unsupported_output', 'The Nitro server entry has an unexpected shape; the compiled profile supports the Nitro version pinned by Fellow.')
  }
  const anchored = join(output, 'server', 'index.compiled.mjs')
  // No `require` here: an ahead-of-time executable has none at the top of an ES module.
  writeFileSync(anchored, source.replace(NITRO_MAIN, "globalThis.__nitro_main__ = Bun.pathToFileURL(process.execPath.replace(/[\\\\/][^\\\\/]*$/, '') + '/server/index.mjs').href;"))
  // What is compiled here is JavaScript Nitro has already bundled, so the application's `tsconfig.json` has nothing to
  // add; the ahead-of-time compiler still reads the nearest one, and stops at `contentMappers` (TS18068) with no flag
  // that allows them. An empty one next to the entry is the nearest.
  const neutral = join(output, 'server', 'tsconfig.json')
  writeFileSync(neutral, '{}\n')
  const out = join(output, aot ? 'aot' : 'compiled')
  rmSync(out, { recursive: true, force: true })
  mkdirSync(out, { recursive: true })
  const executable = join(out, name)
  // With `--splitting`, what is imported on demand stays apart and is read when it is asked for, not at the start.
  const flags = [...(aot ? ['--aot', '--compile-autoload-dotenv'] : ['--splitting']), ...(trim ? ['--trim'] : []), ...(target ? [`--target=${target}`] : [])]
  const child = Bun.spawn([process.execPath, 'build', '--compile', '--minify-syntax', ...flags, anchored, '--outfile', executable], { cwd: root, stdout: 'pipe', stderr: 'pipe' })
  const [stderr, code] = await Promise.all([new Response(child.stderr).text(), child.exited])
  rmSync(anchored, { force: true })
  rmSync(neutral, { force: true })
  if (code !== 0) throw new FellowError('build.compile_failed', `bun build --compile failed: ${stderr.trim().split('\n').slice(-3).join(' ')}`)
  let assets = 0
  if (existsSync(join(output, 'public'))) {
    cpSync(join(output, 'public'), join(out, 'public'), { recursive: true, filter: (path) => (statSync(path).isFile() && assets++, true) })
  }
  const maps = join(output, 'server', STACK_MAPS_FILE)
  if (existsSync(maps)) {
    // Where the executable says that its server is.
    mkdirSync(join(out, 'server'), { recursive: true })
    cpSync(maps, join(out, 'server', STACK_MAPS_FILE))
  }
  return { executable, bytes: statSync(executable).size, assets }
}
