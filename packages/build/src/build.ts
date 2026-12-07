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
  } finally {
    await nitro.close()
  }
  return { output: '.output', client: client.manifest, clientMs: client.ms, totalMs: Math.round(performance.now() - started) }
}
