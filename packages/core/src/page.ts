import { z } from 'zod'
import { getContext, hasPermission, type Identity } from './context'
import { FellowError } from './errors'
import { log } from './logger'
import type { Middleware } from './middleware'
import { runPipeline, type ExecuteOptions, type RouteAccess } from './pipeline'
import { getApp } from './registry'
import type { Arrived } from './as-json'
import { csrfToken } from './session'
import { activeModules } from './lifecycle'
import { validate, type InferOutput, type Schema } from './validation'

type Infer<S> = InferOutput<S>

const DEFERRED = Symbol('fellow.deferred')

export interface Deferred<T> {
  [DEFERRED]: true
  group: string
  resolve: () => Promise<T> | T
}

/** Marks a prop as deferred: it is left out of the first response and loaded by the client right after. */
export function defer<T>(resolve: () => Promise<T> | T, group = 'default'): Deferred<T> {
  return { [DEFERRED]: true, group, resolve }
}

const isDeferred = (value: unknown): value is Deferred<unknown> => typeof value === 'object' && value !== null && DEFERRED in value

type PropsInput<S extends z.ZodType> = { [K in keyof z.input<S>]: z.input<S>[K] | Deferred<z.input<S>[K]> }

export interface PageContract<
  P extends Schema | undefined = Schema | undefined,
  Q extends Schema | undefined = Schema | undefined,
  S extends z.ZodObject = z.ZodObject,
> {
  /** `<module>.<resource>.<page>`. */
  id: string
  /** Browser path, e.g. `/records/documents`. */
  path: string
  /** Page component (`@fellowframework/vue` or `@fellowframework/react`), `<module>/<path>` → `modules/<module>/pages/<path>.vue` or `.tsx`. */
  component: string
  summary?: string
  input?: { params?: P; query?: Q }
  /** Props schema (a Zod object: partial reloads validate a subset of it). Props outside it never reach the browser. */
  props: S
  access: RouteAccess
  tenant: 'required' | 'none'
  middleware?: Middleware[]
  errors?: string[]
  /** Audit successful renders (`true`: the page id is the action). */
  audit?: boolean | string
  /** Feature flag that must be on for the tenant (or globally when `tenant: 'none'`); otherwise the page answers 404. */
  flag?: string
  /**
   * Override server-side rendering for this page: `false` disables SSR even when `ssr: true` in `app.ts`,
   * `true` enables SSR for this page even when global SSR is off (provided an SSR renderer is available).
   */
  ssr?: boolean
  /**
   * Server-rendered parts of the HTML document of a first visit, from the validated props: what crawlers, agents
   * and browsers without JavaScript read. The client replaces `body` when it mounts (there is no hydration), so
   * render the same content the component shows. Not called for Inertia (JSON) visits.
   */
  document?: (args: { props: z.output<S>; request: Request }) => PageDocument | Promise<PageDocument>
  handler: (args: { input: { params: Infer<P>; query: Infer<Q> }; identity: Identity | null; request: Request }) =>
    | Promise<PropsInput<S> | null>
    | PropsInput<S>
    | null
}

export interface FellowPage<P = unknown, Q = unknown, S = unknown> {
  (event: { req: Request & { ip?: string }; context?: { params?: Record<string, string> } }): Promise<Response>
  contract: PageContract & { method: 'GET'; kind: 'page' }
  readonly __types?: { params: P; query: Q; props: S extends z.ZodType ? Arrived<z.output<S>> : never }
}

export interface PageDocument {
  /** Replaces the shell's `<title>`. Plain text: escaped by the framework. */
  title?: string
  /** HTML appended to `<head>` (meta, canonical, JSON-LD). Trusted: escape values with `escapeHtml`. */
  head?: string
  /** HTML placed inside `<div id="app">` until the client mounts. Trusted: escape values with `escapeHtml`. */
  body?: string
}

const HTML_ESCAPES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }

/** Escapes text for HTML content and attribute values. */
export function escapeHtml(value: unknown): string {
  return String(value ?? '').replace(/[&<>"']/g, (char) => HTML_ESCAPES[char]!)
}

export interface PageObject {
  component: string
  props: Record<string, unknown>
  url: string
  version: string
  deferredProps?: Record<string, string[]>
}

export interface PageSsrResult {
  /** Tags rendered into `<head>` (for example from Inertia's `<Head>`). */
  head?: string[]
  /** Full Inertia SSR payload (`<script data-page="app">...</script><div data-server-rendered="true" id="app">...</div>`). */
  body: string
}

export type PageRenderer = (page: PageObject, request: Request) => Promise<PageSsrResult | null> | PageSsrResult | null

const DEFAULT_SHELL = '<!doctype html><html><head><meta charset="utf-8"></head><body><div id="app"></div></body></html>'
let shellLoader: (request: Request) => Promise<string> = async () => DEFAULT_SHELL
let pageRenderer: PageRenderer | null = null

/** Sets how the HTML document is obtained for first visits (the Nitro boot plugin uses the shell built by @fellowframework/build). */
export function setPageShell(loader: (request: Request) => Promise<string>): void {
  shellLoader = loader
}

/** Sets the server-side page renderer (`@fellowframework/vue/ssr` or `@fellowframework/react/ssr`) used on first visits. */
export function setPageRenderer(renderer: PageRenderer | null): void {
  pageRenderer = renderer
}

/** Returns the active server-side page renderer, or null when client-only rendering is used. */
export function getPageRenderer(): PageRenderer | null {
  return pageRenderer
}

function escapeJson(page: PageObject): string {
  return JSON.stringify(page).replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026').replace(/\u2028|\u2029/g, '')
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Merges `extraHead` into the shell's `<head>`, replacing any existing `<meta name="...">`,
 * `<meta property="...">` or `<link rel="canonical">` tags with the same key so per-page metadata
 * overrides `index.html` defaults instead of producing duplicate tags.
 */
function mergeHead(shell: string, extraHead: string): string {
  if (!extraHead) return shell
  const headClose = shell.search(/<\/head>/i)
  if (headClose === -1) return shell
  let head = shell.slice(0, headClose)
  const rest = shell.slice(headClose)

  const metaNames = new Set<string>()
  const metaProps = new Set<string>()
  for (const tag of extraHead.matchAll(/<meta\b([^>]+)>/gi)) {
    const attrs = tag[1]!
    const name = /\bname\s*=\s*(?:"([^"]+)"|'([^']+)')/i.exec(attrs)
    if (name) metaNames.add((name[1] ?? name[2]!).toLowerCase())
    const prop = /\bproperty\s*=\s*(?:"([^"]+)"|'([^']+)')/i.exec(attrs)
    if (prop) metaProps.add((prop[1] ?? prop[2]!).toLowerCase())
  }
  const hasCanonical = /<link\b[^>]*\brel\s*=\s*(?:"canonical"|'canonical')[^>]*>/i.test(extraHead)

  for (const name of metaNames) {
    const pattern = new RegExp(`<meta\\b[^>]*\\bname\\s*=\\s*(?:"${escapeRegex(name)}"|'${escapeRegex(name)}')[^>]*>\\s*`, 'gi')
    head = head.replace(pattern, '')
  }
  for (const prop of metaProps) {
    const pattern = new RegExp(`<meta\\b[^>]*\\bproperty\\s*=\\s*(?:"${escapeRegex(prop)}"|'${escapeRegex(prop)}')[^>]*>\\s*`, 'gi')
    head = head.replace(pattern, '')
  }
  if (hasCanonical) {
    head = head.replace(/<link\b[^>]*\brel\s*=\s*(?:"canonical"|'canonical')[^>]*>\s*/gi, '')
  }
  return `${head}${extraHead}${rest}`
}

async function renderHtml(
  request: Request,
  page: PageObject,
  status = 200,
  document: PageDocument = {},
  ssr?: PageSsrResult | null,
): Promise<Response> {
  let shell = await shellLoader(request)
  // Replacement functions keep `$` sequences in the content literal.
  const ssrHead = ssr?.head?.filter(Boolean) ?? []
  const ssrTitle = ssrHead.find((tag) => /<title\b/i.test(tag))
  const ssrOtherHead = ssrHead.filter((tag) => tag !== ssrTitle)
  if (document.title !== undefined) {
    const title = `<title>${escapeHtml(document.title)}</title>`
    shell = /<title>[\s\S]*?<\/title>/i.test(shell) ? shell.replace(/<title>[\s\S]*?<\/title>/i, () => title) : shell.replace('</head>', () => `${title}</head>`)
  } else if (ssrTitle) {
    shell = /<title>[\s\S]*?<\/title>/i.test(shell) ? shell.replace(/<title>[\s\S]*?<\/title>/i, () => ssrTitle) : shell.replace('</head>', () => `${ssrTitle}</head>`)
  }
  const extraHead = [...ssrOtherHead, ...(document.head ? [document.head] : [])].join('\n')
  if (extraHead) shell = mergeHead(shell, extraHead)
  if (ssr && !document.body) {
    const html = /<div\s+id="app">\s*<\/div>/i.test(shell)
      ? shell.replace(/<div\s+id="app">\s*<\/div>/i, () => ssr.body)
      : shell.includes('<div id="app">')
        ? shell.replace('<div id="app">', () => ssr.body)
        : shell.replace('</body>', () => `${ssr.body}</body>`)
    return new Response(html, { status, headers: { 'content-type': 'text/html; charset=utf-8', vary: 'X-Inertia' } })
  }
  const script = `<script data-page="app" type="application/json">${escapeJson(page)}</script>`
  const html = shell.includes('<div id="app">')
    ? shell.replace('<div id="app">', () => `${script}<div id="app">${document.body ?? ''}`)
    : shell.replace('</body>', () => `${script}${document.body ?? ''}</body>`)
  return new Response(html, { status, headers: { 'content-type': 'text/html; charset=utf-8', vary: 'X-Inertia' } })
}

const version = () => getApp().version ?? process.env.FELLOW_ASSET_VERSION ?? '1'

async function errorPageObject(request: Request, url: string, status: number, code: string, message: string): Promise<PageObject> {
  // The error page renders as for an anonymous visitor: `navigation` and `share()` props (with identity null) are there
  // for an app layout, `auth` and `csrfToken` are not. A failing `share()` must not hide the error itself.
  const shared = await sharedProps(null, request).catch(() => ({}))
  return {
    component: getApp().errorPage ?? 'fellow/Error',
    props: { ...shared, auth: null, csrfToken: null, errors: {}, status, code, message },
    url,
    version: version(),
  }
}

export async function renderErrorPage(request: Request, url: string, status: number, code: string, message: string): Promise<Response> {
  return renderHtml(request, await errorPageObject(request, url, status, code, message), status)
}

/**
 * The HTML answer to a browser visit for a URL that no route or page handles: the page shell with the error page
 * (`errorPage` in app.ts, default `fellow/Error`) and status 404. Used by the Nitro error handler.
 */
export function renderNotFoundPage(request: Request): Promise<Response> {
  return renderErrorPage(request, new URL(request.url).pathname, 404, 'http.not_found', 'Page not found.')
}

async function sharedProps(identity: Identity | null, request: Request): Promise<Record<string, unknown>> {
  const auth = identity
    ? { subject: identity.subject, name: identity.name ?? null, tenantId: identity.tenantId, permissions: identity.permissions, roles: identity.roles ?? [] }
    : null
  return { auth, csrfToken: csrfToken(), errors: {}, navigation: await navigation(identity), ...((await getApp().share?.({ identity, request })) ?? {}) }
}

/** Navigation entries of the modules that serve the tenant, filtered by the caller's permissions. */
async function navigation(identity: Identity | null): Promise<{ module: string; label: string; path: string; icon: string | null }[]> {
  const modules = getApp().modules.filter((module) => module.navigation.length > 0)
  if (!identity || modules.length === 0) return []
  const serving = getApp().moduleActivation && identity.tenantId ? new Set(await activeModules(identity.tenantId).catch(() => [])) : null
  return modules
    .filter((module) => !serving || serving.has(module.id))
    .flatMap((module) =>
      module.navigation
        .filter((entry) => !entry.permission || hasPermission(identity, entry.permission))
        .map((entry) => ({ module: module.id, label: entry.label, path: entry.path, icon: entry.icon ?? null })),
    )
}

/**
 * Declares a page: a GET route that speaks the Inertia protocol, so `@inertiajs/vue3`
 * handles navigation on the client. Same pipeline as routes (auth, tenant, middleware, validation).
 */
export function definePage<P extends Schema | undefined = undefined, Q extends Schema | undefined = undefined, S extends z.ZodObject = z.ZodObject>(
  contract: PageContract<P, Q, S>,
): FellowPage<P, Q, S> {
  const full = { ...(contract as unknown as PageContract), method: 'GET' as const, kind: 'page' as const }
  const handler = ((event) => executePage(full, event.req, { params: event.context?.params, ip: event.req.ip })) as FellowPage<P, Q, S>
  handler.contract = full
  return handler
}

// One partial schema per page, so its compiled fast path is built once and reused.
const partials = new WeakMap<z.ZodObject, z.ZodObject>()
function partialProps(props: z.ZodObject): z.ZodObject {
  let partial = partials.get(props)
  if (!partial) partials.set(props, (partial = props.partial()))
  return partial
}

export function executePage(contract: FellowPage['contract'], request: Request, options: ExecuteOptions = {}): Promise<Response> {
  const inertia = request.headers.get('x-inertia') === 'true'
  const url = new URL(request.url)
  const pageUrl = url.pathname + url.search

  return runPipeline(contract, request, options, {
    async run({ identity, input }) {
      if (inertia && request.headers.get('x-inertia-version') && request.headers.get('x-inertia-version') !== version()) {
        return new Response(null, { status: 409, headers: { 'x-inertia-location': url.href } })
      }
      const raw = await contract.handler({ input: input as never, identity, request })
      const redirectStatus = getContext()?.redirectStatus
      if (redirectStatus && REDIRECT_STATUSES.has(redirectStatus)) {
        const headers = getContext()?.responseHeaders
        const location = headers?.get('location')
        if (inertia && location && /^https?:\/\//i.test(location)) {
          try {
            if (new URL(location).origin !== url.origin) {
              headers?.delete('location')
              return new Response(null, { status: 409, headers: { 'x-inertia-location': location } })
            }
          } catch {
            // Fall through to standard HTTP redirect.
          }
        }
        return new Response(null, { status: redirectStatus })
      }
      if (!raw || typeof raw !== 'object') {
        throw new FellowError('contract.output_invalid', 'The page produced props that violate its contract.')
      }
      const partial = inertia && request.headers.get('x-inertia-partial-component') === contract.component
      const only = partial ? (request.headers.get('x-inertia-partial-data') ?? '').split(',').filter(Boolean) : []
      const except = partial ? (request.headers.get('x-inertia-partial-except') ?? '').split(',').filter(Boolean) : []

      const props: Record<string, unknown> = {}
      const deferredProps: Record<string, string[]> = {}
      for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
        const requested = partial ? (only.length ? only.includes(key) : true) && !except.includes(key) : true
        if (!requested) continue
        if (isDeferred(value)) {
          if (partial) props[key] = await value.resolve()
          else (deferredProps[value.group] ??= []).push(key)
        } else props[key] = value
      }
      // Validate only what is sent: partial responses and deferred props carry a subset.
      const schema = partial || Object.keys(deferredProps).length ? partialProps(contract.props) : contract.props
      const parsed = validate(schema, props)
      if (!parsed.ok) {
        throw new FellowError('contract.output_invalid', 'The page produced props that violate its contract.', { cause: parsed.issues })
      }
      const page: PageObject = {
        component: contract.component,
        props: { ...(await sharedProps(identity, request)), ...(parsed.value as Record<string, unknown>) },
        url: pageUrl,
        version: version(),
        ...(Object.keys(deferredProps).length && { deferredProps }),
      }
      if (inertia) return Response.json(page, { headers: { 'x-inertia': 'true', vary: 'X-Inertia' } })
      // Deferred props are absent on a first visit, for `document` and SSR as for the browser.
      const document = contract.document ? await contract.document({ props: parsed.value as never, request }) : undefined
      let ssr: PageSsrResult | null = null
      const ssrConfig = getApp().ssr
      const globalSsrEnabled = !(ssrConfig === false || (typeof ssrConfig === 'object' && ssrConfig.enabled === false))
      const ssrEnabled = contract.ssr ?? globalSsrEnabled
      if (!document?.body && pageRenderer && ssrEnabled) {
        try {
          // The component runs again in the browser, on JSON: with a `Date` here and its text there, one of the two breaks.
          ssr = await pageRenderer(JSON.parse(JSON.stringify(page)) as PageObject, request)
        } catch (cause) {
          if (typeof ssrConfig === 'object' && ssrConfig.strict) throw cause
          log.warn('page.ssr.fallback', { component: contract.component, url: pageUrl, error: cause instanceof Error ? cause.message : String(cause) })
        }
      }
      return renderHtml(request, page, 200, document, ssr)
    },
    onError(error) {
      const loginPath = getApp().loginPath
      if (error.status === 401 && loginPath) {
        const target = `${loginPath}?redirect=${encodeURIComponent(pageUrl)}`
        return inertia
          ? new Response(null, { status: 409, headers: { 'x-inertia-location': target } })
          : new Response(null, { status: 302, headers: { location: target } })
      }
      if (error.status >= 500) return undefined
      // An Inertia visit gets the error page as an Inertia response with the error status: the client renders it like
      // any page, instead of showing the JSON error in a modal. 409 belongs to the protocol (redirects, asset version).
      if (inertia) {
        if (error.status === 409) return undefined
        return errorPageObject(request, pageUrl, error.status, error.code, error.message).then((errorPage) =>
          Response.json(errorPage, { status: error.status, headers: { 'x-inertia': 'true', vary: 'X-Inertia' } }),
        )
      }
      // Non-Inertia visits get an HTML document; the client renders the error page (`errorPage` in app.ts).
      return renderErrorPage(request, pageUrl, error.status, error.code, error.status >= 500 ? 'An unexpected error occurred.' : error.message)
    },
  })
}
