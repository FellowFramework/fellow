import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { STACK_MAPS_FILE } from '@fellowframework/core'
import { build, copyPublicAssets, createNitro, prepare, prerender } from 'nitro/builder'
import { buildClient, type ClientManifest, type ClientSourcemap } from './client'
import { appNitroConfig } from './nitro'
import { hasClientEntry } from './shell'

export interface BuildResult {
  output: string
  client: ClientManifest | null
  clientMs: number
  totalMs: number
}

/** One file with the positions of every map of the server, which the server reads at its first error. The source code stays out. */
function gatherStackMaps(folder: string): void {
  if (!existsSync(folder)) return
  const maps: Record<string, object> = {}
  for (const file of (readdirSync(folder, { recursive: true }) as string[]).filter((name) => name.endsWith('.mjs.map'))) {
    const { version, sources, mappings } = JSON.parse(readFileSync(join(folder, file), 'utf8')) as { version: number; sources: string[]; mappings: string }
    maps[file.replaceAll('\\', '/').replace(/\.map$/, '')] = { version, sources, names: [], mappings }
    rmSync(join(folder, file))
    // Bun looks for the map that a file names, and warns in the log of production when it is not there.
    const script = join(folder, file.replace(/\.map$/, ''))
    writeFileSync(script, readFileSync(script, 'utf8').replace(/\n\/\/# sourceMappingURL=[^\n]*\s*$/, '\n'))
  }
  if (Object.keys(maps).length > 0) writeFileSync(join(folder, STACK_MAPS_FILE), JSON.stringify(maps))
}

/**
 * Production build: the client with Bun.build (when `index.html` exists), then the server with Nitro's Bun builder,
 * both in this Bun process. Output: .output/ (start with `bun .output/server/index.mjs`).
 */
export async function buildApp(root: string, options: { preset?: string; logLevel?: number; sourcemap?: ClientSourcemap } = {}): Promise<BuildResult> {
  const started = performance.now()
  const client = hasClientEntry(root) ? await buildClient(root, { production: true, sourcemap: options.sourcemap }) : { manifest: null, ms: 0 }
  const nitro = await createNitro(await appNitroConfig(root, { dev: false, preset: options.preset, logLevel: options.logLevel }) as never)
  try {
    await prepare(nitro)
    await copyPublicAssets(nitro)
    await prerender(nitro)
    await build(nitro)
    gatherStackMaps(nitro.options.output.serverDir)
  } finally {
    await nitro.close()
  }
  return { output: '.output', client: client.manifest, clientMs: client.ms, totalMs: Math.round(performance.now() - started) }
}
