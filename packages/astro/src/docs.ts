import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { dirname, join, posix } from 'node:path'
import type { FrameworkManifest } from '@fellowframework/core/manifest'
import { fillTemplate, manifestPlaceholders } from './template'

export { fillTemplate, manifestPlaceholders } from './template'
export type { ExitCodeInfo, FrameworkManifest, FrameworkPackage, FrameworkTemplate } from '@fellowframework/core/manifest'

// Reads the documentation shipped in the installed @fellowframework/core (its docs/ directory). Nothing here
// imports the framework runtime, so it works wherever the site is built.

export interface DocsTopic {
  /** `routes`, `adr/0017-bun-nitro-without-vite`. */
  slug: string
  title: string
  description: string
  /** Navigation group: `Start`, `Build`, ..., `More` for unlisted guides, `Decisions` for ADRs. */
  group: string
  /** Position in reading order, across groups. */
  order: number
}

export interface DocsGroup {
  label: string
  topics: DocsTopic[]
}

export interface DocsOptions {
  /** Project root used to find node_modules. Default: the current directory. */
  root?: string
  /** URL prefix of the documentation pages. Default: `/docs`. */
  base?: string
  /** Where links to files outside docs/ point. Default: the Fellow repository on GitHub. */
  repository?: string
}

/** Reading order. A guide that is not listed still appears, under "More": new docs need no change here. */
export const DOCS_GROUPS: [label: string, slugs: string[]][] = [
  ['Start', ['getting-started', 'conventions', 'principles']],
  ['Build', ['modules', 'routes', 'pages', 'database', 'services', 'auth', 'tenancy', 'knowledge', 'ai', 'testing']],
  ['Front ends', ['vue', 'react', 'astro']],
  ['Agents and CLI', ['agents', 'cli', 'diagnostics']],
  ['Operate', ['operations', 'deployment', 'dependencies']],
  ['Ecosystem', ['publishing', 'versioning', 'upgrading']],
]

/** Directory of the installed @fellowframework/core, searched upwards from `root`. */
export function corePackageDir(root = process.cwd()): string {
  for (let dir = root; ; dir = dirname(dir)) {
    const candidate = join(dir, 'node_modules/@fellowframework/core')
    if (existsSync(join(candidate, 'package.json'))) return candidate
    if (dirname(dir) === dir) throw new Error(`@fellowframework/core is not installed (searched node_modules from ${root} upwards).`)
  }
}

export function frameworkVersion(root?: string): string {
  return (JSON.parse(readFileSync(join(corePackageDir(root), 'package.json'), 'utf8')) as { version: string }).version
}

/** Reads the manifest shipped inside the installed @fellowframework/core. */
export function frameworkManifest(root?: string): FrameworkManifest {
  const dir = corePackageDir(root)
  const version = (JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as { version: string }).version
  const raw = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8')) as Omit<FrameworkManifest, 'version'>
  return { version, ...raw }
}

/** The Markdown source of one topic, or null when there is no such document. */
export function readTopic(slug: string, root?: string): string | null {
  if (!/^(adr\/)?[a-z0-9-]+$/.test(slug)) return null
  const file = join(corePackageDir(root), 'docs', `${slug}.md`)
  return existsSync(file) ? readFileSync(file, 'utf8') : null
}

const plain = (markdown: string) =>
  markdown
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/(\*+|`)/g, '')
    .replace(/(^|[\s(])_([^_\n]+)_(?=[\s).,;:!?]|$)/g, '$1$2')
    .replace(/\s+/g, ' ')
    .trim()

function describe(slug: string, markdown: string): Pick<DocsTopic, 'slug' | 'title' | 'description'> {
  const title = /^#\s+(.+)$/m.exec(markdown)?.[1]?.trim() ?? slug
  const withoutFences = markdown.replace(/```[\s\S]*?```/g, '')
  const candidates = withoutFences
    .split(/\n{2,}/)
    .map((block) => block.trim())
    .filter((block) => block && !/^(#|\||[-*] |\d+\. |>)/.test(block))
  // Prefer a standalone prose sentence; only keep a lead-in paragraph (with trailing colon stripped) when none comes first.
  const firstProse = candidates[0] ?? ''
  const raw = !plain(firstProse).endsWith(':') ? firstProse : firstProse.replace(/:\s*$/, '.')
  const text = plain(raw)
  return { slug, title: plain(title), description: text.length > 180 ? `${text.slice(0, 177).replace(/\s+\S*$/, '')}…` : text }
}

/** Every document of the installed version, grouped in reading order. */
export function docsNavigation(root?: string): DocsGroup[] {
  const docs = join(corePackageDir(root), 'docs')
  const slugsIn = (dir: string, prefix: string) =>
    existsSync(dir) ? readdirSync(dir).filter((name) => name.endsWith('.md')).sort().map((name) => `${prefix}${name.slice(0, -3)}`) : []
  const guides = slugsIn(docs, '')
  const listed = new Set(DOCS_GROUPS.flatMap(([, slugs]) => slugs))
  const layout: [string, string[]][] = [
    ...DOCS_GROUPS.map(([label, slugs]) => [label, slugs.filter((slug) => guides.includes(slug))] as [string, string[]]),
    ['More', guides.filter((slug) => !listed.has(slug))],
    ['Decisions', slugsIn(join(docs, 'adr'), 'adr/')],
  ]
  let order = 0
  return layout
    .filter(([, slugs]) => slugs.length > 0)
    .map(([label, slugs]) => ({ label, topics: slugs.map((slug) => ({ ...describe(slug, readTopic(slug, root)!), group: label, order: order++ })) }))
}

export const docsTopics = (root?: string): DocsTopic[] => docsNavigation(root).flatMap((group) => group.topics)

/**
 * Makes a document's Markdown link to the pages of a site: relative `.md` links and `fellow docs <topic>`
 * mentions become links under `base`; links to files outside docs/ go to the repository. Code blocks are kept.
 */
export function linkTopic(slug: string, markdown: string, known: ReadonlySet<string>, options: DocsOptions = {}): string {
  const base = (options.base ?? '/docs').replace(/\/$/, '')
  const repository = options.repository ?? 'https://github.com/FellowFramework/fellow'
  const directory = posix.dirname(slug)
  let fenced = false
  return markdown
    .split('\n')
    .map((line) => {
      if (/^\s*(```|~~~)/.test(line)) fenced = !fenced
      if (fenced) return line
      return line
        .replace(/\]\((?!https?:|mailto:|#|\/)([^)\s#]+)(#[^)\s]*)?\)/g, (_, path: string, hash = '') => {
          const target = posix.normalize(posix.join(directory, path))
          if (path.endsWith('.md') && known.has(target.slice(0, -3))) return `](${base}/${target.slice(0, -3)}${hash})`
          return `](${repository}/blob/main/${posix.normalize(posix.join('packages/core/docs', directory, path))}${hash})`
        })
        .replace(/(?<!\[)`fellow docs ([a-z0-9/-]+)`/g, (whole, topic: string) => (known.has(topic) && topic !== slug ? `[${whole}](${base}/${topic})` : whole))
    })
    .join('\n')
}

export interface AgentRenderOptions extends DocsOptions {
  /** Public origin of the site (e.g. `https://fellow.run`). Empty string yields root-relative URLs. */
  site?: string
  /** Site root used to resolve relative template file paths (`llms`, `llmsFull`, `indexMarkdown`). Default: `root`. */
  projectRoot?: string
  /** Extra `{{key}}` template values merged on top of the manifest placeholders. */
  vars?: Record<string, string>
}

const cleanOrigin = (site?: string) => (site ? site.replace(/\/+$/, '') : '')
const cleanBase = (base?: string) => {
  const value = (base ?? '/docs').replace(/\/+$/, '')
  return value.startsWith('/') ? value : `/${value}`
}

/** Resolves a template option: either a path to a file on disk or inline Markdown text. */
export function resolveTemplateSource(value: string | undefined, root = process.cwd()): { content: string; file?: string } | null {
  if (!value) return null
  if (!value.includes('\n') && !value.startsWith('#')) {
    const file = value.startsWith('/') ? value : join(root, value)
    if (existsSync(file)) return { content: readFileSync(file, 'utf8'), file }
  }
  return { content: value }
}

const DEFAULT_LLMS_TEMPLATE = `# Fellow Framework

> Documentation for Fellow Framework {{version}} ({{stage}}). License: {{license}}. Source: {{repository}}.

{{docs}}
`

const DEFAULT_LLMS_FULL_TEMPLATE = `# Fellow Framework — full context for agents

> Fellow Framework {{version}} ({{stage}}). License: {{license}}. Source: {{repository}}.
`

/** Renders `/llms.txt` from the installed Fellow docs and an optional template (`{{docs}}`, `{{version}}`, etc.). */
export function renderLlmsTxt(options: AgentRenderOptions & { template?: string } = {}): string {
  const root = options.root ?? process.cwd()
  const base = cleanBase(options.base)
  const origin = cleanOrigin(options.site)
  const manifest = frameworkManifest(root)
  const groups = docsNavigation(root)
  const index = groups
    .map(
      (group) =>
        `## Documentation: ${group.label}\n\n${group.topics
          .map((topic) => `- [${topic.title}](${origin}${base}/${topic.slug}.md)${topic.description ? `: ${topic.description}` : ''}`)
          .join('\n')}`,
    )
    .join('\n\n')
  const source = resolveTemplateSource(options.template, options.projectRoot ?? root)?.content ?? DEFAULT_LLMS_TEMPLATE
  const filled = fillTemplate(source, manifest, { ...options.vars, docs: index })
  return source.includes('{{docs}}') ? filled : `${filled.trimEnd()}\n\n${index}\n`
}

function prefixHeadings(markdown: string, title: string): string {
  const withoutH1 = markdown.replace(/^# .+\r?\n/, '')
  let fenced = false
  return withoutH1
    .split('\n')
    .map((line) => {
      if (/^\s*(```|~~~)/.test(line)) fenced = !fenced
      if (fenced) return line
      return line.replace(/^## (.+)$/, (_, heading: string) => `## ${title} — ${heading}`)
    })
    .join('\n')
}

/** Renders `/llms-full.txt`: optional site preamble plus every installed documentation page with titled `## ` sections. */
export function renderLlmsFullTxt(options: AgentRenderOptions & { template?: string } = {}): string {
  const root = options.root ?? process.cwd()
  const base = cleanBase(options.base)
  const origin = cleanOrigin(options.site)
  const manifest = frameworkManifest(root)
  const topics = docsTopics(root)
  const known = new Set(topics.map((topic) => topic.slug))
  const documentation = topics
    .map((topic) => {
      const linked = linkTopic(topic.slug, readTopic(topic.slug, root)!, known, options)
      const body = prefixHeadings(linked, topic.title).trimEnd()
      return `## ${topic.title}\n\nSource: ${origin}${base}/${topic.slug}\n${body}`
    })
    .join('\n\n')
  const source = resolveTemplateSource(options.template, options.projectRoot ?? root)?.content ?? DEFAULT_LLMS_FULL_TEMPLATE
  const preamble = fillTemplate(source, manifest, options.vars).trimEnd()
  return `${preamble}\n\n${documentation}\n`
}

/** Renders `/docs.json`: installed version, framework manifest and every documentation page. */
export function renderDocsJson(options: Pick<DocsOptions, 'root'> = {}): string {
  const root = options.root ?? process.cwd()
  const manifest = frameworkManifest(root)
  const pages = docsTopics(root).map((topic) => ({
    id: topic.slug,
    title: topic.title,
    description: topic.description,
    group: topic.group,
  }))
  return `${JSON.stringify({ version: manifest.version, manifest, pages }, null, 2)}\n`
}

/** Renders `/sitemap.xml` listing the site's HTML pages (never `.md` copies). */
export function renderSitemapXml(options: AgentRenderOptions & { include?: string[]; exclude?: string[] } = {}): string {
  const root = options.root ?? process.cwd()
  const base = cleanBase(options.base)
  const origin = cleanOrigin(options.site)
  const excluded = new Set(options.exclude ?? [])
  const rawPaths = ['/', base, ...docsTopics(root).map((topic) => `${base}/${topic.slug}`), ...(options.include ?? [])]
  const seen = new Set<string>()
  const paths: string[] = []
  for (const path of rawPaths) {
    const clean = path === '/' ? '/' : `/${path.replace(/^\/+|\/+$/g, '')}`
    if (seen.has(clean) || excluded.has(clean)) continue
    seen.add(clean)
    paths.push(clean)
  }
  const urls = paths.map((path) => `  <url><loc>${origin}${path}</loc></url>`).join('\n')
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls}\n</urlset>\n`
}

/** Renders `/index.md` from a template with manifest placeholders expanded. */
export function renderIndexMarkdown(options: AgentRenderOptions & { template: string }): string {
  const root = options.root ?? process.cwd()
  const manifest = frameworkManifest(root)
  const source = resolveTemplateSource(options.template, options.projectRoot ?? root)?.content ?? options.template
  return fillTemplate(source, manifest, options.vars)
}

/** Renders static `_headers` rules (Cloudflare / Netlify) for the generated agent routes and Markdown Link headers. */
export function renderStaticHeaders(options: { root?: string; base?: string; site?: string; indexMarkdown?: boolean; llms?: boolean; llmsFull?: boolean; docsJson?: boolean; markdown?: boolean } = {}): string {
  const root = options.root ?? process.cwd()
  const base = cleanBase(options.base)
  const origin = cleanOrigin(options.site)
  const lines: string[] = ['# Generated by @fellowframework/astro']
  if (options.llms !== false) {
    lines.push('', '/*', '  Link: </llms.txt>; rel="alternate"; type="text/plain"; title="llms.txt"')
    lines.push('', '/llms.txt', '  Content-Type: text/plain; charset=utf-8', '  Access-Control-Allow-Origin: *')
  }
  if (options.llmsFull !== false) {
    lines.push('', '/llms-full.txt', '  Content-Type: text/plain; charset=utf-8', '  Access-Control-Allow-Origin: *')
  }
  if (options.docsJson !== false) {
    lines.push('', '/docs.json', '  Content-Type: application/json; charset=utf-8', '  Access-Control-Allow-Origin: *')
  }
  if (options.indexMarkdown) {
    lines.push('', '/', '  Link: </index.md>; rel="alternate"; type="text/markdown"')
    lines.push('', '/index.md', '  Content-Type: text/markdown; charset=utf-8', '  Access-Control-Allow-Origin: *')
    if (origin) lines.push(`  Link: <${origin}/>; rel="canonical"`)
  }
  if (options.markdown !== false) {
    lines.push('', `${base}/*.md`, '  Content-Type: text/markdown; charset=utf-8', '  Access-Control-Allow-Origin: *')
    for (const topic of docsTopics(root)) {
      lines.push('', `${base}/${topic.slug}`, `  Link: <${base}/${topic.slug}.md>; rel="alternate"; type="text/markdown"`)
      if (origin) lines.push('', `${base}/${topic.slug}.md`, `  Link: <${origin}${base}/${topic.slug}>; rel="canonical"`)
    }
  }
  return `${lines.join('\n')}\n`
}
