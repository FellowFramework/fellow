import { createInertiaApp } from '@inertiajs/react'
import type { ComponentType, ReactElement, ReactNode } from 'react'
import { renderToString } from 'react-dom/server'
import type { PageObject, PageRenderer, PageSsrResult } from '@fellowframework/core'
import type { FellowReactAppOptions, PageComponent } from './app'
import ErrorPage from './Error'

export type FellowReactSsrOptions = Pick<FellowReactAppOptions, 'pages' | 'title' | 'layout' | 'wrap'>

/**
 * Builds a server-side renderer for React 19 Inertia v3 pages. Passed to `setPageRenderer()`
 * (automatically wired by Nitro when `ssr: true` is set in `app.ts`, or exported from `src/ssr.tsx`).
 */
export function createFellowSsr(options: FellowReactSsrOptions): PageRenderer {
  const index = new Map(Object.entries(options.pages))
  return async (page: PageObject): Promise<PageSsrResult | null> => {
    const rendered = (await createInertiaApp({
      page: page as never,
      render: renderToString,
      title: options.title,
      resolve: async (name: string) => {
        if (name === 'fellow/Error') return ErrorPage as never
        const load = index.get(name)
        if (!load) throw new Error(`Page component "${name}" not found. Expected modules/${name.replace('/', '/pages/')}.tsx`)
        const module = (await load()) as { default: PageComponent }
        if (options.layout && module.default.layout === undefined) module.default.layout = options.layout
        return module.default as never
      },
      setup({ App, props }: { App: ComponentType<Record<string, unknown>>; props: Record<string, unknown> }) {
        const node: ReactNode = <App {...props} />
        return (options.wrap ? options.wrap(node) : node) as ReactElement
      },
    } as never)) as { head: string[]; body: string } | void
    return rendered ? { head: rendered.head, body: rendered.body } : null
  }
}
