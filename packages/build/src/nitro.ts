import { join } from 'node:path'
import { fellowNitro } from '@fellowframework/core/nitro'
import { SHELL_FILE } from './shell'

export const COMPATIBILITY_DATE = '2026-12-03'



export interface AppNitroOptions {
  dev: boolean
  preset?: string
  /** Port of the Fellow dev module server, proxied by Nitro on /_fellow/dev (dev only). */
  modulePort?: number
  /** Nitro log level (consola): 0 silent, 3 info. */
  logLevel?: number
}

/**
 * Nitro options for a Fellow application, used through `nitro/builder` (no Nitro CLI, so no `node` shebang).
 * The Bun builder bundles the server; module routes, pages, the boot plugin and the page shell come from
 * `fellowNitro()`.
 */
export async function appNitroConfig(root: string, options: AppNitroOptions) {
  const fellow = await fellowNitro(root)
  return {
    rootDir: root,
    dev: options.dev,
    preset: options.dev ? 'nitro-dev' : (options.preset ?? 'bun'),
    builder: 'bun' as const,
    compatibilityDate: COMPATIBILITY_DATE,
    logLevel: options.logLevel ?? 3,
    alias: { '~': root },
    // Nitro would pick index.html (with the unbuilt /src/main.ts) as its catch-all renderer; use the built shell, so
    // URLs without a route still boot the client, which shows the not-found page.
    renderer: { template: join(root, SHELL_FILE) },
    ...fellow,
    // The dev worker runs inside Bun too. With Nitro's default `node` target for the nitro-dev preset, Bun.build
    // emits `import ... from "node:bun"` for `bun` (nitrojs/nitro#4999, fixed on main by #5043, unreleased).
    ...(options.dev ? { bunConfig: { target: 'bun' as const } } : {}),
    ...(options.dev && options.modulePort ? { devProxy: { '/_fellow/dev/**': { target: `http://127.0.0.1:${options.modulePort}` } } } : {}),
  }
}
