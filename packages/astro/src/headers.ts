// Pure Web-Standard Link headers for agent-readable Astro sites (zero Node/Bun imports: safe in Astro middleware,
// Cloudflare Workers, Bun and Deno).

export interface AgentHeadersOptions {
  /** Public origin (e.g. `https://fellow.run`). Used for `rel="canonical"` on Markdown copies. */
  site?: string
  /** URL prefix of documentation pages. Default: `/docs`. */
  base?: string
  /** Whether `/llms.txt` is served. Default: `true`. */
  llms?: boolean
  /** Whether `/index.md` is served for `/`. Default: `false`. */
  indexMarkdown?: boolean
  /** Whether `<base>/<slug>.md` copies are served. Default: `true`. */
  markdown?: boolean
  /** Known doc slugs. When provided, only known slugs under `base` receive the Markdown alternate Link header. */
  topics?: ReadonlySet<string>
  /** Path prefixes that must receive `X-Robots-Tag: noindex, nofollow` (e.g. `['/blog']`). */
  noindexPrefixes?: string[]
}

const normalizeBase = (base = '/docs') => {
  const clean = base.replace(/\/+$/, '')
  return clean.startsWith('/') ? clean : `/${clean}`
}

const normalizePath = (pathname: string) => (pathname.length > 1 ? pathname.replace(/\/+$/, '') : pathname)

/** The HTML page a Markdown copy belongs to, or null when `pathname` is not a Markdown copy. */
export function htmlPathForMarkdown(pathname: string, options: Pick<AgentHeadersOptions, 'base' | 'indexMarkdown'> = {}): string | null {
  const clean = normalizePath(pathname)
  if (options.indexMarkdown !== false && clean === '/index.md') return '/'
  const base = normalizeBase(options.base)
  if (clean.startsWith(`${base}/`) && clean.endsWith('.md')) {
    const slug = clean.slice(base.length + 1, -3)
    if (/^(adr\/)?[a-z0-9-]+$/.test(slug)) return `${base}/${slug}`
  }
  return null
}

/** The Markdown copy of an HTML page path, or null when the page has none. */
export function markdownPathForHtml(pathname: string, options: Pick<AgentHeadersOptions, 'base' | 'indexMarkdown' | 'markdown' | 'topics'> = {}): string | null {
  const clean = normalizePath(pathname).replace(/\.html$/, '') || '/'
  if (clean === '/') return options.indexMarkdown ? '/index.md' : null
  if (options.markdown === false) return null
  const base = normalizeBase(options.base)
  if (!clean.startsWith(`${base}/`)) return null
  const slug = clean.slice(base.length + 1)
  if (!/^(adr\/)?[a-z0-9-]+$/.test(slug)) return null
  if (options.topics && !options.topics.has(slug)) return null
  return `${base}/${slug}.md`
}

/** True when `pathname` looks like an HTML page (no non-HTML file extension). */
const isHtmlPath = (pathname: string) => {
  const last = pathname.split('/').pop() ?? ''
  return !last.includes('.') || last.endsWith('.html')
}

/**
 * Returns the HTTP `Link` header entries for `pathname`:
 * - HTML pages get `rel="alternate"` pointing to `/llms.txt` and, when available, their `.md` copy.
 * - Markdown copies get `rel="canonical"` pointing to their HTML page (when `site` is given).
 */
export function agentLinkHeaders(pathname: string, options: AgentHeadersOptions = {}): string[] {
  const clean = normalizePath(pathname)
  const html = htmlPathForMarkdown(clean, options)
  if (html) {
    if (!options.site) return []
    const origin = options.site.replace(/\/+$/, '')
    return [`<${origin}${html}>; rel="canonical"`]
  }
  if (!isHtmlPath(clean)) return []
  const links: string[] = []
  if (options.llms !== false) links.push('</llms.txt>; rel="alternate"; type="text/plain"; title="llms.txt"')
  const md = markdownPathForHtml(clean, options)
  if (md) links.push(`<${md}>; rel="alternate"; type="text/markdown"`)
  return links
}

const matchesPrefix = (pathname: string, prefixes: string[] | undefined): boolean => {
  if (!prefixes?.length) return false
  const clean = normalizePath(pathname).replace(/\.html$/, '') || '/'
  return prefixes.some((raw) => {
    const prefix = normalizeBase(raw)
    return clean === prefix || clean.startsWith(`${prefix}/`)
  })
}

/** Appends missing agent `Link` headers (and `X-Robots-Tag` for `noindexPrefixes`) to an OK response. */
export function applyAgentHeaders(response: Response, pathname: string, options: AgentHeadersOptions = {}): Response {
  if (!response.ok) return response
  const noindex = matchesPrefix(pathname, options.noindexPrefixes)
  const wanted = agentLinkHeaders(pathname, options)
  const existing = response.headers.get('link') ?? ''
  const missing = wanted.filter((entry) => {
    const target = /^<([^>]+)>/.exec(entry)?.[1]
    return !target || !existing.includes(`<${target}>`)
  })
  const needsRobots = noindex && !response.headers.has('x-robots-tag')
  if (missing.length === 0 && !needsRobots) return response
  try {
    for (const entry of missing) response.headers.append('link', entry)
    if (needsRobots) response.headers.set('x-robots-tag', 'noindex, nofollow')
    return response
  } catch {
    const clone = new Response(response.body, response)
    for (const entry of missing) clone.headers.append('link', entry)
    if (needsRobots) clone.headers.set('x-robots-tag', 'noindex, nofollow')
    return clone
  }
}
