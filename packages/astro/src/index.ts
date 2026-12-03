import type { AstroIntegration } from 'astro'
import type { Loader } from 'astro/loaders'
import { corePackageDir, docsTopics, frameworkVersion, linkTopic, readTopic, type DocsOptions } from './docs'

export { DOCS_GROUPS, corePackageDir, docsNavigation, docsTopics, frameworkVersion, linkTopic, readTopic, type DocsGroup, type DocsOptions, type DocsTopic } from './docs'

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
      const root = options.root ?? new URL(config.root).pathname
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

/**
 * Astro integration. Adds the virtual module `virtual:fellow`, which exports `version` (the installed
 * @fellowframework/core) for layouts and pages.
 */
export default function fellow(): AstroIntegration {
  const id = 'virtual:fellow'
  return {
    name: '@fellowframework/astro',
    hooks: {
      'astro:config:setup': ({ updateConfig, config }) => {
        const version = frameworkVersion(new URL(config.root).pathname)
        updateConfig({
          vite: {
            plugins: [
              {
                name: 'fellow:virtual',
                resolveId: (source: string) => (source === id ? `\0${id}` : undefined),
                load: (resolved: string) => (resolved === `\0${id}` ? `export const version = ${JSON.stringify(version)}` : undefined),
              },
            ],
          },
        })
      },
    },
  }
}
