import { isIP } from 'node:net'
import { join } from 'node:path'
import { NO_SSR, fellowNitro, prerenderRoutes, type readApplication } from '@fellowframework/core/nitro'
import { aliasPlugin, cssStubPlugin, vuePlugin } from './plugins'

/** The Nitro preset behaviour this version was tested against. */
export const COMPATIBILITY_DATE = '2026-12-24'

export interface AppNitroOptions {
  dev: boolean
  preset?: string
  /** Port of the Fellow dev module server, proxied by Nitro on /_fellow/dev (dev only). */
  modulePort?: number
  /** Nitro log level (consola): 0 silent, 3 info. */
  logLevel?: number
  /** Host names, IP addresses and CIDR ranges the dev server answers besides this computer (dev only). */
  allow?: string[]
  /** The routes and the generated modules, when they were already read (dev only). */
  fellow?: Awaited<ReturnType<typeof readApplication>>['nitro']
}

/** Nitro's dev server answers this computer and the clients it approved; `allow` adds names and addresses to that. */
function devAccess(allow: string[]) {
  const address = (entry: string) => isIP(entry.split('/')[0]!) !== 0
  return { trustedHosts: allow.filter((entry) => !address(entry)), trustedIPs: allow.filter(address) }
}

/**
 * Nitro options for a Fellow application, used through `nitro/builder` (no Nitro CLI, so no `node` shebang).
 * The Bun builder bundles the server; module routes, pages, the boot plugin and the page shell come from
 * `fellowNitro()`.
 */
export async function appNitroConfig(root: string, options: AppNitroOptions) {
  const fellow = options.fellow ?? (await fellowNitro(root))
  // A static build has no server: every public page becomes an HTML file, and the links in what the pages render
  // on the server (`document` in definePage) lead to the pages with parameters. `/docs/vue` is written as
  // `docs/vue.html`, not `docs/vue/index.html`: hosts serve the first at the page's own path, and redirect the
  // second to `/docs/vue/`, which is no longer the URL the application links to.
  const prerender =
    !options.dev && options.preset === 'static'
      ? { prerender: { routes: await prerenderRoutes(root), crawlLinks: true, failOnError: true, autoSubfolderIndex: false } }
      : {}
  // What the server will import says it: a single page may ask for it, without `ssr` in app.ts.
  const ssrEnabled = fellow.virtual['#fellow/ssr']() !== NO_SSR
  const bunConfig: Record<string, unknown> = {
    // The dev worker and the prerenderer of a static build run inside Bun too, but Nitro's Bun builder targets Bun
    // only for the `bun` preset, and any other target cannot import `bun` (still so in Nitro 3.0.26122300, after
    // nitrojs/nitro#5043).
    ...(options.dev || options.preset === 'static' ? { target: 'bun' as const } : {}),
    ...(ssrEnabled ? { plugins: [aliasPlugin(root), vuePlugin({ production: !options.dev, ssr: true }), cssStubPlugin()] } : {}),
  }
  return {
    rootDir: root,
    dev: options.dev,
    preset: options.dev ? 'nitro-dev' : (options.preset ?? 'bun'),
    builder: 'bun' as const,
    compatibilityDate: COMPATIBILITY_DATE,
    // Nitro installs optional packages it misses during a local build. A Fellow build uses what the project committed.
    deps: { install: false },
    logLevel: options.logLevel ?? 3,
    // What Nitro suggests at the end of a build, in commands that exist where there is only Bun: by itself it says `npx`.
    framework: {
      previewCommand: options.preset === 'static' ? 'bunx --bun nitro preview' : 'bun .output/server/index.mjs',
      deployCommand: 'bunx --bun nitro deploy --prebuilt',
    },
    alias: { '~': root },
    // Disable Nitro's catch-all HTML renderer: every Fellow page is served by its own `definePage` route handler
    // via `#fellow/shell`, so unmatched URLs (such as `/missing` or `/_fellow/missing.js`) return a real 404.
    renderer: false as const,
    // A `server.ts` in the folder of the project would answer every URL that no route has, without sign-in, tenant or limits.
    serverEntry: false as const,
    // From the files of the server back to the ones of the application, for the errors of production (`gatherStackMaps`).
    sourcemap: !options.dev && options.preset !== 'static',
    // Beside each script and style, the same in br, gzip and zstd: the server sends the one the browser takes, and compresses
    // nothing while it answers. The host of a static site does this by itself.
    compressPublicAssets: !options.dev && options.preset !== 'static',
    ...fellow,
    ...prerender,
    // Every file the client build writes to public/_fellow/ has a content hash in its name: a year, immutable, so
    // a returning visitor does not revalidate scripts, styles and fonts on every page (Nitro sends no Cache-Control
    // for public/ otherwise). Misses there stay 404 with `no-store`.
    ...(!options.dev ? { publicAssets: [{ dir: join(root, 'public', '_fellow'), baseURL: '/_fellow', maxAge: 31_536_000 }] } : {}),
    ...(Object.keys(bunConfig).length ? { bunConfig } : {}),
    ...(options.dev && options.allow?.length ? { devServer: { accessControl: devAccess(options.allow) } } : {}),
    ...(options.dev && options.modulePort ? { devProxy: { '/_fellow/dev/**': { target: `http://127.0.0.1:${options.modulePort}` } } } : {}),
  }
}
