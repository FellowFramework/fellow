import { join } from 'node:path'
import { fellowNitro, hasSsrEnabled, prerenderRoutes } from '@fellowframework/core/nitro'
import { aliasPlugin, cssStubPlugin, vuePlugin } from './plugins'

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
  // A static build has no server: every public page becomes an HTML file, and the links in what the pages render
  // on the server (`document` in definePage) lead to the pages with parameters. `/docs/vue` is written as
  // `docs/vue.html`, not `docs/vue/index.html`: hosts serve the first at the page's own path, and redirect the
  // second to `/docs/vue/`, which is no longer the URL the application links to.
  const prerender =
    !options.dev && options.preset === 'static'
      ? { prerender: { routes: await prerenderRoutes(root), crawlLinks: true, failOnError: true, autoSubfolderIndex: false } }
      : {}
  const ssrEnabled = hasSsrEnabled(root)
  const bunConfig: Record<string, unknown> = {
    // The dev worker and the prerenderer of a static build run inside Bun too. With Nitro's default `node` target
    // for those presets, Bun.build emits `import ... from "node:bun"` for `bun` (nitrojs/nitro#4999, fixed on main
    // by #5043, unreleased).
    ...(options.dev || options.preset === 'static' ? { target: 'bun' as const } : {}),
    ...(ssrEnabled ? { plugins: [aliasPlugin(root), vuePlugin({ production: !options.dev, ssr: true }), cssStubPlugin()] } : {}),
  }
  return {
    rootDir: root,
    dev: options.dev,
    preset: options.dev ? 'nitro-dev' : (options.preset ?? 'bun'),
    builder: 'bun' as const,
    compatibilityDate: COMPATIBILITY_DATE,
    logLevel: options.logLevel ?? 3,
    alias: { '~': root },
    // Disable Nitro's catch-all HTML renderer: every Fellow page is served by its own `definePage` route handler
    // via `#fellow/shell`, so unmatched URLs (such as `/missing` or `/_fellow/missing.js`) return a real 404.
    renderer: false as const,
    ...fellow,
    ...prerender,
    // Every file the client build writes to public/_fellow/ has a content hash in its name: a year, immutable, so
    // a returning visitor does not revalidate scripts, styles and fonts on every page (Nitro sends no Cache-Control
    // for public/ otherwise). Misses there stay 404 with `no-store`.
    ...(!options.dev ? { publicAssets: [{ dir: join(root, 'public', '_fellow'), baseURL: '/_fellow', maxAge: 31_536_000 }] } : {}),
    ...(Object.keys(bunConfig).length ? { bunConfig } : {}),
    ...(options.dev && options.modulePort ? { devProxy: { '/_fellow/dev/**': { target: `http://127.0.0.1:${options.modulePort}` } } } : {}),
  }
}
