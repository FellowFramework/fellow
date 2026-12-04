import { existsSync, readFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import type { Schema } from '../validation'
import type { KnowledgeParts } from '../knowledge'
import type { RouteAccess } from '../pipeline'
import { toJsonSchema } from '../schema'
import { isPage, type Project } from './discovery'

interface JsonSchema {
  type?: string | string[]
  properties?: Record<string, JsonSchema>
  required?: string[]
  items?: JsonSchema
  enum?: unknown[]
  description?: string
  format?: string
}

/**
 * One document as sections: the title becomes a `## ` heading and every `## ` heading below it carries the title
 * ("## Billing — Refunds"), so each section still says where it comes from when it is read alone.
 */
export function documentSections(markdown: string, fallbackTitle: string): string {
  const lines = markdown.replace(/\r\n/g, '\n').split('\n')
  const first = lines.findIndex((line) => line.trim() !== '')
  let title = fallbackTitle
  if (first >= 0 && /^# /.test(lines[first]!)) {
    title = lines[first]!.slice(2).trim()
    lines.splice(0, first + 1)
  }
  let fenced = false
  const body = lines.map((line) => {
    if (/^(```|~~~)/.test(line)) fenced = !fenced
    if (fenced) return line
    if (/^# /.test(line)) return `## ${title} — ${line.slice(2).trim()}`
    return /^## /.test(line) ? `## ${title} — ${line.slice(3).trim()}` : line
  })
  return `## ${title}\n\n${body.join('\n').trim()}`.trim()
}

/** The Markdown files of `<root>/docs`, as sections. `README.md` and `index.md` come first. */
export function docsKnowledge(root: string, directory = 'docs'): string {
  const dir = join(root, directory)
  if (!existsSync(dir)) return ''
  const files = [...new Bun.Glob('**/*.md').scanSync({ cwd: dir, onlyFiles: true })].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b))
  return files.map((file) => documentSections(readFileSync(join(dir, file), 'utf8'), basename(file, '.md'))).join('\n\n')
}

const rank = (file: string) => (/^(readme|index)\.md$/i.test(file) ? 0 : 1)

function typeOf(schema: JsonSchema): string {
  if (schema.enum) return schema.enum.map((value) => JSON.stringify(value)).join(' | ')
  const type = Array.isArray(schema.type) ? schema.type.join(' | ') : (schema.type ?? 'any')
  if (type === 'array') return `${schema.items ? typeOf(schema.items) : 'any'}[]`
  return schema.format ? `${type}, ${schema.format}` : type
}

function fields(schema: Schema | undefined, io: 'input' | 'output'): string | null {
  if (!schema) return null
  const json = toJsonSchema(schema, io) as JsonSchema
  if (!json.properties) return typeOf(json)
  const list = Object.entries(json.properties).map(([name, property]) => {
    const optional = json.required?.includes(name) ? '' : ', optional'
    return `\`${name}\` (${typeOf(property)}${optional})${property.description ? `: ${property.description}` : ''}`
  })
  return list.length ? list.join('; ') : 'none'
}

/** Routes, pages, permissions and roles in plain words, one section per module and one per operation. */
export function contractsKnowledge(project: Project): string {
  const permissions = new Map<string, string>()
  for (const module of project.modules) for (const [key, description] of Object.entries(module.manifest?.permissions ?? {})) permissions.set(key, description)
  const accessOf = (access: RouteAccess) =>
    access === 'public'
      ? 'public (no sign-in)'
      : access === 'authenticated'
        ? 'any signed-in user'
        : `permission \`${access.permission}\`${permissions.has(access.permission) ? ` (${permissions.get(access.permission)})` : ''}`

  const sections: string[] = []
  for (const module of project.modules) {
    const manifest = module.manifest
    const intro = [`## Module ${module.id}`, '', manifest?.description ?? manifest?.name ?? `The \`${module.id}\` module.`]
    const owned = Object.entries(manifest?.permissions ?? {})
    if (owned.length) intro.push('', 'Permissions:', ...owned.map(([key, description]) => `- \`${key}\`: ${description}`))
    const roles = Object.entries(manifest?.roles ?? {})
    if (roles.length) intro.push('', 'Roles:', ...roles.map(([key, role]) => `- \`${key}\`: ${role.description} Grants ${role.permissions.map((p) => `\`${p}\``).join(', ')}.`))
    sections.push(intro.join('\n'))

    for (const { contract } of module.routes) {
      const page = isPage(contract)
      const method = page ? 'GET' : contract.method
      const lines = [
        `## ${page ? 'Page' : 'Route'} ${contract.id}${contract.summary ? ` — ${contract.summary}` : ''}`,
        '',
        `\`${method} ${contract.path}\`${page ? ' (a screen of the application)' : ''}`,
        '',
        `- Module: \`${module.id}\``,
        `- Who may use it: ${accessOf(contract.access)}`,
        `- Tenant: ${contract.tenant === 'required' ? 'runs inside the tenant of the signed-in user' : 'not bound to a tenant'}`,
      ]
      const input = contract.input as { params?: Schema; query?: Schema; body?: Schema } | undefined
      for (const [label, schema] of [['Path parameters', input?.params], ['Query', input?.query], ['Body', input?.body]] as const) {
        const text = fields(schema, 'input')
        if (text) lines.push(`- ${label}: ${text}`)
      }
      if (!page) {
        lines.push(`- Returns: ${fields(contract.output, 'output')}`)
        if (contract.errors?.length) lines.push(`- Errors: ${contract.errors.map((code) => `\`${code}\``).join(', ')}`)
      }
      sections.push(lines.join('\n'))
    }
  }
  return sections.join('\n\n')
}

/** Everything the application can say about itself, generated from `docs/` and from the contracts. */
export function buildKnowledge(project: Project, options: { title?: string } = {}): KnowledgeParts {
  let title = options.title
  if (!title) {
    try {
      title = (JSON.parse(readFileSync(join(project.root, 'package.json'), 'utf8')) as { name?: string }).name
    } catch {
      // no package.json: keep the default
    }
  }
  return { title: title ?? 'Fellow application', docs: docsKnowledge(project.root), contracts: contractsKnowledge(project) }
}
