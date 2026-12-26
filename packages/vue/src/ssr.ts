import { createInertiaApp } from '@inertiajs/vue3'
import { createSSRApp, h, type Component, type DefineComponent, type Plugin } from 'vue'
import { renderToString } from 'vue/server-renderer'
import type { PageObject, PageRenderer } from '@fellowframework/core'
import ErrorPage from './Error.vue'

export interface FellowVueSsrOptions {
  pages: Record<string, () => Promise<unknown>>
  title?: (title: string) => string
  layout?: Component
  plugins?: Plugin[]
}

/**
 * Builds a server-side renderer for Vue 3 Inertia v3 pages. Passed to `setPageRenderer()`
 * (automatically wired by Nitro when `ssr: true` is set in `app.ts`, or exported from `src/ssr.ts`).
 */
export function createFellowSsr(options: FellowVueSsrOptions): PageRenderer {
  const index = new Map(Object.entries(options.pages))
  return async (page: PageObject) => {
    const rendered = await createInertiaApp({
      page: page as never,
      render: renderToString,
      title: options.title,
      resolve: async (name: string) => {
        if (name === 'fellow/Error') return ErrorPage as unknown as DefineComponent
        const load = index.get(name)
        if (!load) throw new Error(`Page component "${name}" not found. Expected modules/${name.replace('/', '/pages/')}.vue`)
        const module = (await load()) as { default: DefineComponent & { layout?: unknown } }
        if (options.layout && module.default.layout === undefined) module.default.layout = options.layout as never
        return module.default
      },
      setup({ App, props, plugin }) {
        const app = createSSRApp({ render: () => h(App, props) }).use(plugin)
        for (const extra of options.plugins ?? []) app.use(extra)
        return app
      },
    })
    return rendered ? { head: rendered.head, body: rendered.body } : null
  }
}
