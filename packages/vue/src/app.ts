import { createInertiaApp, router, usePage } from '@inertiajs/vue3'
import { computed, createApp, createSSRApp, h, type Component, type DefineComponent, type Plugin } from 'vue'
import ErrorPage from './Error.vue'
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

type PageModules = Record<string, () => Promise<unknown>>

let currentProps: Partial<SharedProps> = {}

/**
 * Boots the Vue application over Inertia. `pages` is the map generated in `src/fellow.gen.ts`
 * (`import { pages } from './fellow.gen'`): component `records/documents/Index` loads
 * `modules/records/pages/documents/Index.vue` on demand.
 */
export function createFellowApp(options: {
  pages: PageModules
  title?: (title: string) => string
  plugins?: Plugin[]
  layout?: Component
  progress?: { color?: string } | false
}): Promise<unknown> {
  const index = new Map(Object.entries(options.pages))
  // A URL that no page handles has no page object: show the built-in not-found page.
  if (typeof document !== 'undefined' && !document.querySelector('script[data-page="app"]')) {
    createApp(ErrorPage, { status: 404, code: 'http.not_found', message: 'Page not found.' }).mount('#app')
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
      if (name === 'fellow/Error') return ErrorPage as unknown as DefineComponent
      const load = index.get(name)
      if (!load) throw new Error(`Page component "${name}" not found. Expected modules/${name.replace('/', '/pages/')}.vue`)
      const module = (await load()) as { default: DefineComponent & { layout?: unknown } }
      if (options.layout && module.default.layout === undefined) module.default.layout = options.layout as never
      return module.default
    },
    setup({ el, App, props, plugin }) {
      currentProps = props.initialPage.props as Partial<SharedProps>
      const hydrate = el.hasAttribute('data-server-rendered') && el.innerHTML.trim().length > 0
      const app = (hydrate ? createSSRApp : createApp)({ render: () => h(App, props) }).use(plugin)
      for (const extra of options.plugins ?? []) app.use(extra)
      app.mount(el)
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
  const auth = computed(() => page.props.auth ?? null)
  return {
    auth,
    isAuthenticated: computed(() => auth.value !== null),
    can: (permission: string) => (auth.value?.permissions ?? []).some((granted) => matches(granted, permission)),
  }
}
