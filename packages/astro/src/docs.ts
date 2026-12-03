import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { dirname, join, posix } from 'node:path'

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
  ['Build', ['modules', 'routes', 'pages', 'database', 'services', 'auth', 'tenancy', 'knowledge', 'testing']],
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

/** The Markdown source of one topic, or null when there is no such document. */
export function readTopic(slug: string, root?: string): string | null {
  if (!/^(adr\/)?[a-z0-9-]+$/.test(slug)) return null
  const file = join(corePackageDir(root), 'docs', `${slug}.md`)
  return existsSync(file) ? readFileSync(file, 'utf8') : null
}

const plain = (markdown: string) => markdown.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1').replace(/[*_`]/g, '').replace(/\s+/g, ' ').trim()

function describe(slug: string, markdown: string): Pick<DocsTopic, 'slug' | 'title' | 'description'> {
  const title = /^#\s+(.+)$/m.exec(markdown)?.[1]?.trim() ?? slug
  const paragraph = markdown
    .split(/\n{2,}/)
    .map((block) => block.trim())
    .find((block) => block && !/^(#|```|\||[-*] |\d+\. |>)/.test(block))
  const text = plain(paragraph ?? '')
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
