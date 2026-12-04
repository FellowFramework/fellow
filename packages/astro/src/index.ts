import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { AstroIntegration } from 'astro'
import type { Loader } from 'astro/loaders'
import {
  corePackageDir,
  docsTopics,
  frameworkManifest,
  frameworkVersion,
  linkTopic,
  readTopic,
  renderStaticHeaders,
  resolveTemplateSource,
  type DocsOptions,
} from './docs'

export {
  DOCS_GROUPS,
  corePackageDir,
  docsNavigation,
  docsTopics,
  fillTemplate,
  frameworkManifest,
  frameworkVersion,
  linkTopic,
  manifestPlaceholders,
  readTopic,
  renderDocsJson,
  renderIndexMarkdown,
  renderLlmsFullTxt,
  renderLlmsTxt,
  renderSitemapXml,
  renderStaticHeaders,
  type AgentRenderOptions,
  type DocsGroup,
  type DocsOptions,
  type DocsTopic,
  type ExitCodeInfo,
  type FrameworkManifest,
  type FrameworkPackage,
  type FrameworkTemplate,
} from './docs'
export { agentLinkHeaders, applyAgentHeaders, htmlPathForMarkdown, markdownPathForHtml, type AgentHeadersOptions } from './headers'

export interface FellowRoutesOptions {
  /** Generate `/llms.txt`. Default: `true`. */
  llms?: boolean
  /** Generate `/llms-full.txt`. Default: `true`. */
  llmsFull?: boolean
  /** Generate `<base>/<slug>.md` for every documentation page. Default: `true`. */
  markdown?: boolean
  /** Generate `/docs.json` (version, manifest and page list). Default: `true`. */
  docsJson?: boolean
  /** Generate `/sitemap.xml` listing the site's HTML pages. Default: `true`. */
  sitemap?: boolean
  /** Add Astro middleware that attaches `Link` headers pointing to `/llms.txt` and Markdown copies. Default: `true`. */
  linkHeader?: boolean
}

export interface FellowAstroOptions extends DocsOptions {
  /**
   * Generate the standard agent routes (`/llms.txt`, `/llms-full.txt`, `<base>/[...slug].md`,
   * `/docs.json`, `/sitemap.xml`, and `/index.md` when `indexMarkdown` is set) and Markdown `Link` middleware.
   * Default: `true`. Pass `false` to disable all of them, or an object to configure individual routes.
   */
  routes?: boolean | FellowRoutesOptions
  /**
   * Template for `/llms.txt`: a path relative to the project root (e.g. `'content/llms.md'`) or inline Markdown.
   * Placeholders like `{{version}}`, `{{docs}}` and `{{mcpToolCount}}` are expanded from the installed manifest.
   */
  llms?: string
  /** Preamble template for `/llms-full.txt` (path relative to the project root or inline Markdown). */
  llmsFull?: string
  /**
   * Template for `/index.md` (path relative to the project root or inline Markdown).
   * When set, `/index.md` is generated and `/` gets a Markdown `Link` header.
   */
  indexMarkdown?: string
  /** Additional or excluded HTML paths for `/sitemap.xml`. */
  sitemap?: {
    include?: string[]
    exclude?: string[]
  }
  /** Write static `_headers` rules (Cloudflare Pages / Netlify) into the build output directory. Default: `false`. */
  headers?: boolean
  /** Extra `{{key}}` template values merged on top of the manifest placeholders. */
  vars?: Record<string, string>
}

/**
 * Content loader: the documentation of the installed @fellowframework/core as a collection. Each entry has the
 * topic's `slug` as id, `title`, `description`, `group` and `order` as data, the Markdown as `body` (with links
 * between documents pointing at `base`) and the HTML rendered by Astro's Markdown pipeline.
 *
 *   // src/content.config.ts
 *   export const collections = { docs: defineCollection({ loader: fellowDocs() }) }
 */
export function fellowDocs(options: DocsOptions = {}): Loader {
  return {
    name: 'fellow-docs',
    async load({ store, renderMarkdown, generateDigest, logger, watcher, config }) {
      const root = options.root ?? fileURLToPath(config.root)
      const sync = async () => {
        const topics = docsTopics(root)
        const known = new Set(topics.map((topic) => topic.slug))
        store.clear()
        for (const topic of topics) {
          const body = linkTopic(topic.slug, readTopic(topic.slug, root)!, known, options)
          store.set({ id: topic.slug, data: { ...topic }, body, digest: generateDigest(body), rendered: await renderMarkdown(body) })
        }
        logger.info(`${topics.length} documents from @fellowframework/core@${frameworkVersion(root)}`)
      }
      await sync()
      // In `astro dev`, a reinstalled or locally linked framework updates the pages without a restart.
      const docs = `${corePackageDir(root)}/docs`
      watcher?.add(docs)
      watcher?.on('change', (file) => {
        if (file.startsWith(docs)) void sync()
      })
    },
  }
}

interface AstroEndpointContext {
  request: Request
  params: Record<string, string | undefined>
  clientAddress?: string
}

/** A Fellow route or page: what `defineRoute` and `definePage` return. */
type FellowHandler = (event: { req: Request & { ip?: string }; context?: { params?: Record<string, string> } }) => Promise<Response>

/**
 * Serves a Fellow route from an Astro endpoint, with the whole Fellow pipeline (identity, permission, tenant,
 * validation). The Astro server must run on Bun: @fellowframework/core does not run on Node.js or in workerd.
 *
 *   // src/pages/api/documents.ts
 *   export const prerender = false
 *   export const GET = fellowEndpoint(listDocuments)
 */
export function fellowEndpoint(route: FellowHandler): (context: AstroEndpointContext) => Promise<Response> {
  return (context) => {
    const { request, params } = context
    let ip: string | undefined
    try {
      ip = context.clientAddress
    } catch {
      // Astro throws when the adapter cannot tell the client address (prerendering).
    }
    const defined = Object.fromEntries(Object.entries(params).filter((entry): entry is [string, string] => entry[1] !== undefined))
    return route({ req: Object.assign(request, ip ? { ip } : {}), context: { params: defined } })
  }
}

const hasUserRoute = (root: string, relativePath: string) =>
  ['.ts', '.js', '.mts', '.mjs'].some((ext) => existsSync(join(root, 'src/pages', `${relativePath}${ext}`)))

function shouldEnable(routes: FellowAstroOptions['routes'], key: keyof FellowRoutesOptions, root: string, userRoute?: string): boolean {
  if (routes === false) return false
  const explicit = typeof routes === 'object' ? routes[key] : undefined
  if (explicit === false) return false
  if (explicit === true) return true
  if (userRoute && hasUserRoute(root, userRoute)) return false
  return true
}

/**
 * Astro integration. Adds `virtual:fellow` (`version`, `manifest`, `fill`), generates the agent routes
 * (`/llms.txt`, `/llms-full.txt`, `<base>/[...slug].md`, `/docs.json`, `/sitemap.xml`, and `/index.md`
 * when `indexMarkdown` is set) and registers the Markdown `Link` header middleware.
 */
export default function fellow(options: FellowAstroOptions = {}): AstroIntegration {
  const virtualId = 'virtual:fellow'
  const optionsId = 'virtual:fellow:options'
  const base = (options.base ?? '/docs').replace(/\/+$/, '') || '/docs'
  const baseRel = base.replace(/^\/+/, '')

  let resolvedRoot = options.root ?? ''
  let resolvedSite: string | undefined
  let llmsEnabled = false
  let llmsFullEnabled = false
  let markdownEnabled = false
  let docsJsonEnabled = false
  let indexMarkdownEnabled = false

  return {
    name: '@fellowframework/astro',
    hooks: {
      'astro:config:setup': ({ updateConfig, config, injectRoute, addMiddleware, addWatchFile }) => {
        const projectRoot = fileURLToPath(config.root)
        resolvedRoot = options.root ?? projectRoot
        resolvedSite = config.site ? new URL(config.site).origin : undefined
        const manifest = frameworkManifest(resolvedRoot)
        const topics = docsTopics(resolvedRoot)

        llmsEnabled = shouldEnable(options.routes, 'llms', projectRoot, 'llms.txt')
        llmsFullEnabled = shouldEnable(options.routes, 'llmsFull', projectRoot, 'llms-full.txt')
        markdownEnabled = shouldEnable(options.routes, 'markdown', projectRoot, `${baseRel}/[...slug].md`)
        docsJsonEnabled = shouldEnable(options.routes, 'docsJson', projectRoot, 'docs.json')
        const sitemapEnabled = shouldEnable(options.routes, 'sitemap', projectRoot, 'sitemap.xml')
        const linkHeaderEnabled = shouldEnable(options.routes, 'linkHeader', projectRoot)
        indexMarkdownEnabled = Boolean(options.indexMarkdown) && options.routes !== false && !hasUserRoute(projectRoot, 'index.md')

        for (const template of [options.llms, options.llmsFull, options.indexMarkdown]) {
          const found = resolveTemplateSource(template, projectRoot)
          if (found?.file) addWatchFile?.(found.file)
        }

        const internalConfig = {
          root: resolvedRoot,
          projectRoot,
          base,
          repository: options.repository,
          site: resolvedSite,
          llms: options.llms,
          llmsFull: options.llmsFull,
          indexMarkdown: options.indexMarkdown,
          sitemapInclude: options.sitemap?.include,
          sitemapExclude: options.sitemap?.exclude,
          vars: options.vars,
          linkHeader: linkHeaderEnabled,
          llmsEnabled,
          indexMarkdownEnabled,
          markdownEnabled,
          topicSlugs: topics.map((topic) => topic.slug),
        }

        updateConfig({
          vite: {
            plugins: [
              {
                name: 'fellow:virtual',
                resolveId: (source: string) => {
                  if (source === virtualId) return `\0${virtualId}`
                  if (source === optionsId) return `\0${optionsId}`
                  return undefined
                },
                load: (resolved: string) => {
                  if (resolved === `\0${virtualId}`) {
                    return [
                      `import { fillTemplate } from '@fellowframework/astro/template'`,
                      `export const version = ${JSON.stringify(manifest.version)}`,
                      `export const manifest = ${JSON.stringify(manifest)}`,
                      `const vars = ${JSON.stringify(options.vars ?? {})}`,
                      `export const fill = (template, extra) => fillTemplate(template, manifest, extra ? { ...vars, ...extra } : vars)`,
                    ].join('\n')
                  }
                  if (resolved === `\0${optionsId}`) {
                    return `export default ${JSON.stringify(internalConfig)}`
                  }
                  return undefined
                },
              },
            ],
          },
        })

        if (llmsEnabled) injectRoute?.({ pattern: '/llms.txt', entrypoint: new URL('./routes/llms.txt.ts', import.meta.url), prerender: true })
        if (llmsFullEnabled) injectRoute?.({ pattern: '/llms-full.txt', entrypoint: new URL('./routes/llms-full.txt.ts', import.meta.url), prerender: true })
        if (markdownEnabled) injectRoute?.({ pattern: `${base}/[...slug].md`, entrypoint: new URL('./routes/docs-md.ts', import.meta.url), prerender: true })
        if (docsJsonEnabled) injectRoute?.({ pattern: '/docs.json', entrypoint: new URL('./routes/docs.json.ts', import.meta.url), prerender: true })
        if (sitemapEnabled) injectRoute?.({ pattern: '/sitemap.xml', entrypoint: new URL('./routes/sitemap.xml.ts', import.meta.url), prerender: true })
        if (indexMarkdownEnabled) injectRoute?.({ pattern: '/index.md', entrypoint: new URL('./routes/index.md.ts', import.meta.url), prerender: true })
        if (linkHeaderEnabled) addMiddleware?.({ order: 'post', entrypoint: new URL('./middleware.ts', import.meta.url) })
      },
      'astro:build:done': ({ dir }) => {
        if (!options.headers) return
        const outDir = fileURLToPath(dir)
        const target = join(outDir, '_headers')
        const generated = renderStaticHeaders({
          root: resolvedRoot,
          base,
          site: resolvedSite,
          indexMarkdown: indexMarkdownEnabled,
          llms: llmsEnabled,
          llmsFull: llmsFullEnabled,
          docsJson: docsJsonEnabled,
          markdown: markdownEnabled,
        })
        const existing = existsSync(target) ? readFileSync(target, 'utf8').trimEnd() : ''
        writeFileSync(target, existing ? `${existing}\n\n${generated}` : generated)
      },
    },
  }
}
