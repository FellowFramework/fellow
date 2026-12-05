import { createInertiaApp, router, usePage } from '@inertiajs/react'
import { StrictMode, useCallback, useMemo, type ComponentType, type ReactNode } from 'react'
import { createRoot, hydrateRoot } from 'react-dom/client'
import ErrorPage from './Error'
import { setCsrfSource } from './client'

export interface AuthProps {
  subject: string
  name: string | null
  tenantId: string | null
  permissions: string[]
  roles: string[]
}

export interface SharedProps {
  auth: AuthProps | null
  csrfToken: string | null
  [key: string]: unknown
}

export type LayoutFunction = (page: ReactNode) => ReactNode

export type PageComponent<P = Record<string, unknown>> = ComponentType<P> & {
  layout?: LayoutFunction | ComponentType<{ children: ReactNode }>
}

type PageModules = Record<string, () => Promise<unknown>>

let currentProps: Partial<SharedProps> = {}

export interface FellowReactAppOptions {
  pages: PageModules
  title?: (title: string) => string
  layout?: LayoutFunction | ComponentType<{ children: ReactNode }>
  wrap?: (element: ReactNode) => ReactNode
  strict?: boolean
  progress?: { color?: string } | false
}

/**
 * Boots the React 19 application over Inertia v3. `pages` is the map generated in `src/fellow.gen.ts`
 * (`import { pages } from './fellow.gen'`): component `records/documents/Index` loads
 * `modules/records/pages/documents/Index.tsx` on demand.
 */
export function createFellowApp(options: FellowReactAppOptions): Promise<unknown> {
  const index = new Map(Object.entries(options.pages))
  const wrapElement = (node: ReactNode): ReactNode => {
    const wrapped = options.wrap ? options.wrap(node) : node
    return options.strict === false ? wrapped : <StrictMode>{wrapped}</StrictMode>
  }

  // A URL that no page handles has no page object: show the built-in not-found page.
  if (typeof document !== 'undefined' && !document.querySelector('script[data-page="app"]')) {
    const mount = document.getElementById('app')
    if (mount) createRoot(mount).render(wrapElement(<ErrorPage status={404} code="http.not_found" message="Page not found." />))
    return Promise.resolve()
  }

  setCsrfSource(() => currentProps.csrfToken)
  router.on('navigate', (event) => {
    currentProps = event.detail.page.props as Partial<SharedProps>
  })

  return createInertiaApp({
    title: options.title,
    progress: options.progress === false ? false : { color: options.progress?.color ?? '#4b5563' },
    resolve: async (name: string) => {
      if (name === 'fellow/Error') return ErrorPage as never
      const load = index.get(name)
      if (!load) throw new Error(`Page component "${name}" not found. Expected modules/${name.replace('/', '/pages/')}.tsx`)
      const module = (await load()) as { default: PageComponent }
      if (options.layout && module.default.layout === undefined) module.default.layout = options.layout
      return module.default as never
    },
    setup({ el, App, props }) {
      currentProps = props.initialPage.props as Partial<SharedProps>
      const tree = wrapElement(<App {...props} />)
      if (el.hasAttribute('data-server-rendered') && el.innerHTML.trim().length > 0) {
        hydrateRoot(el, tree)
      } else {
        createRoot(el).render(tree)
      }
    },
  })
}

function matches(granted: string, permission: string): boolean {
  return granted === '*' || granted === permission || (granted.endsWith('.*') && permission.startsWith(granted.slice(0, -1)))
}

/**
 * Current identity and a `can()` helper for presentation. It hides buttons; it never protects
 * anything: the server authorizes every operation again.
 */
export function useAuth() {
  const page = usePage<SharedProps>()
  const auth = page.props.auth ?? null
  const permissions = auth?.permissions ?? []
  const can = useCallback((permission: string) => permissions.some((granted) => matches(granted, permission)), [permissions])
  return useMemo(
    () => ({
      auth,
      isAuthenticated: auth !== null,
      can,
    }),
    [auth, can],
  )
}
