import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { RouteAccess } from '@fellowframework/core'
import type { Intelligence } from '@fellowframework/core/project'
import { hashContent } from './snapshot'

export const DOCS_DIR = join(dirname(Bun.resolveSync('@fellowframework/core/package.json', import.meta.dir)), 'docs')

export interface SearchItem {
  kind: string
  name: string
  /** Project-relative file, or `fellow docs <topic>` for framework docs. */
  file: string
  line?: number
  summary: string
  text: string
  /** Absolute path used to read excerpts. */
  source?: string
}

export interface SearchResult extends Omit<SearchItem, 'text' | 'source'> {
  score: number
}

const accessLabel = (access: RouteAccess) => (typeof access === 'string' ? access : access.permission)

// Portuguese and English vocabulary of business requests mapped to the terms used in code.
// Lexical search with stemming and synonyms; embeddings can be added behind the same interface.
const SYNONYMS: Record<string, string[]> = {
  documento: ['document'], usuario: ['user', 'account'], conta: ['account'], permissao: ['permission'], papel: ['role'], perfil: ['role'],
  pagina: ['page'], tela: ['page'], rota: ['route'], tabela: ['table', 'migration'], teste: ['test'], entidade: ['entity'], evento: ['event'],
  notificacao: ['notification'], aviso: ['notification'], arquivo: ['file', 'storage', 'upload'], anexo: ['file', 'upload', 'storage'],
  criar: ['create'], cadastrar: ['create'], novo: ['create'], listar: ['list'], lista: ['list'], buscar: ['list', 'get', 'search'], ver: ['get', 'show'],
  editar: ['update'], alterar: ['update'], atualizar: ['update'], remover: ['delete'], apagar: ['delete'], excluir: ['delete'], arquivar: ['archive'],
  entrar: ['login', 'session'], sair: ['logout', 'session'], senha: ['password'], acesso: ['access', 'permission'], inquilino: ['tenant'], cliente: ['tenant'],
  formulario: ['form', 'page'], politica: ['policy'], fila: ['queue', 'job'], tarefa: ['task', 'job'], configuracao: ['config'], cache: ['cache'],
  status: ['status', 'state'], situacao: ['status'], responsavel: ['owner', 'assignee'], atribuir: ['assign'], encaminhar: ['assign', 'forward'],
  protocolo: ['records', 'document'], prazo: ['deadline', 'due'], data: ['date'], migracao: ['migration'], email: ['mail', 'email'], mensagem: ['message'],
  auth: ['login', 'session', 'permission'], signin: ['login', 'session'], delete: ['remove'], remove: ['delete'],
}

const strip = (value: string) => value.normalize('NFD').replace(/[̀-ͯ]/g, '')

function stem(word: string): string {
  if (word.length <= 3) return word
  return word
    .replace(/coes$/, 'cao')
    .replace(/(ies)$/, 'y')
    .replace(/(sses)$/, 'ss')
    .replace(/([^s])s$/, '$1')
}

/** Splits identifiers (camelCase, dots, underscores, paths) and text into normalized terms. */
export function tokenize(text: string): string[] {
  return strip(text.replace(/([a-z0-9])([A-Z])/g, '$1 $2'))
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((term) => term.length > 1)
    .map(stem)
}

export function expandQuery(query: string): string[] {
  const terms = tokenize(query)
  const expanded = new Set(terms)
  for (const term of terms) for (const synonym of SYNONYMS[term] ?? []) expanded.add(stem(synonym))
  return [...expanded]
}

/** Every searchable element of the project: contracts, code, migrations, tests and documentation. */
export function buildItems(root: string, intel: Intelligence): SearchItem[] {
  const items: SearchItem[] = []
  const abs = (file: string) => join(root, file)
  for (const module of intel.modules) {
    items.push({ kind: 'module', name: module.id, file: `${module.dir}/module.ts`, source: abs(`${module.dir}/module.ts`), summary: `${module.name ?? module.id}@${module.version} permissions: ${Object.keys(module.permissions).join(', ') || 'none'}`, text: `${module.id} ${module.name} ${module.description} ${Object.entries(module.permissions).flat().join(' ')} ${Object.keys(module.roles).join(' ')}` })
    for (const route of module.routes) items.push({ kind: 'route', name: route.id, file: route.file, line: route.line, source: abs(route.file), summary: `${route.method} ${route.path} · ${accessLabel(route.access)}`, text: `${route.id} ${route.method} ${route.path} ${route.summary ?? ''} ${accessLabel(route.access)} ${JSON.stringify(route.input)} ${route.errors.join(' ')}` })
    for (const page of module.pages) {
      items.push({ kind: 'page', name: page.id, file: page.file, source: abs(page.file), summary: `GET ${page.path} · ${page.component}`, text: `${page.id} ${page.path} ${page.component} ${page.summary ?? ''} ${JSON.stringify(page.props)}` })
      if (existsSync(abs(page.componentFile))) items.push({ kind: 'component', name: page.component, file: page.componentFile, source: abs(page.componentFile), summary: `Vue component of ${page.id}`, text: `${page.component} ${readFileSync(abs(page.componentFile), 'utf8').slice(0, 4000)}` })
    }
    for (const policy of module.policies) items.push({ kind: 'policy', name: policy.name, file: policy.file, source: abs(policy.file), summary: `abilities: ${policy.abilities.join(', ')}`, text: `${policy.name} policy ${policy.abilities.join(' ')}` })
    for (const notification of module.notifications) items.push({ kind: 'notification', name: notification.name, file: notification.file, source: abs(notification.file), summary: `channels: ${notification.channels.join(', ')}`, text: `${notification.name} notification ${notification.channels.join(' ')}` })
    for (const entity of module.entities) items.push({ kind: 'entity', name: entity.name, file: entity.file, source: abs(entity.file), summary: `table ${entity.table}; fields: ${Object.keys((entity.schema as { properties?: object })?.properties ?? {}).join(', ')}`, text: `${entity.name} entity ${entity.table} ${Object.keys((entity.schema as { properties?: object })?.properties ?? {}).join(' ')}` })
    for (const event of module.events) items.push({ kind: 'event', name: `${event.name}@${event.version}`, file: event.file, source: abs(event.file), summary: 'event', text: `${event.name} event ${JSON.stringify(event.payload)}` })
    for (const service of module.services) {
      const code = existsSync(abs(service.file)) ? readFileSync(abs(service.file), 'utf8') : ''
      for (const name of service.exports) {
        const line = code.split('\n').findIndex((text) => new RegExp(`export\\s+(async\\s+)?(function|const|class)\\s+${name}\\b`).test(text)) + 1
        items.push({ kind: 'service', name, file: service.file, line: line || undefined, source: abs(service.file), summary: `export of ${service.file}`, text: `${name} ${service.file} service` })
      }
    }
    for (const migration of module.migrations) items.push({ kind: 'migration', name: migration.name, file: migration.file, source: abs(migration.file), summary: `creates ${migration.creates.join(', ') || 'nothing'}${migration.destructive ? ' · destructive' : ''}`, text: `${migration.name} migration ${migration.creates.join(' ')}` })
    for (const file of module.tests) {
      const code = existsSync(abs(file)) ? readFileSync(abs(file), 'utf8') : ''
      const names = [...code.matchAll(/\btest(?:\.\w+)?\(\s*['"`](.+?)['"`]/g)].map((match) => match[1]!)
      items.push({ kind: 'test', name: file, file, source: abs(file), summary: `${names.length} test(s)`, text: `${file} test ${names.join(' ')}` })
    }
  }
  const docs = (dir: string, label: (file: string) => string, kind: string, display: (file: string) => string) => {
    if (!existsSync(dir)) return
    for (const file of readdirSync(dir).filter((name) => name.endsWith('.md')).sort()) {
      const path = join(dir, file)
      const lines = readFileSync(path, 'utf8').split('\n')
      let start = 0
      for (let index = 1; index <= lines.length; index++) {
        if (index === lines.length || lines[index]!.startsWith('## ')) {
          const section = lines.slice(start, index)
          const heading = section[0]!.replace(/^#+ /, '')
          items.push({ kind, name: `${label(file)}: ${heading}`, file: display(file), line: start + 1, source: path, summary: section.slice(1).find((line) => line.trim())?.slice(0, 160) ?? '', text: section.join(' ') })
          start = index
        }
      }
    }
  }
  docs(DOCS_DIR, (file) => file.replace(/\.md$/, ''), 'docs', (file) => `fellow docs ${file.replace(/\.md$/, '')}`)
  docs(join(DOCS_DIR, 'adr'), (file) => `ADR ${file.slice(0, 4)}`, 'decision', (file) => `fellow docs adr/${file.replace(/\.md$/, '')}`)
  docs(join(root, 'docs'), (file) => file.replace(/\.md$/, ''), 'project-docs', (file) => `docs/${file}`)
  docs(join(root, 'docs', 'adr'), (file) => `ADR ${file.slice(0, 4)}`, 'decision', (file) => `docs/adr/${file}`)
  if (existsSync(join(root, 'AGENTS.md'))) docs(root, () => 'conventions', 'conventions', (file) => file)
  return items.filter((item) => item.kind !== 'conventions' || item.file === 'AGENTS.md')
}

/** BM25 ranking. Names weigh more than descriptions. */
export function search(items: SearchItem[], query: string, limit = 10): SearchResult[] {
  const terms = expandQuery(query)
  if (terms.length === 0) return []
  const documents = items.map((item) => {
    const name = tokenize(item.name)
    const body = tokenize(`${item.summary} ${item.text}`)
    return [...name, ...name, ...name, ...body]
  })
  const average = documents.reduce((sum, document) => sum + document.length, 0) / Math.max(documents.length, 1)
  const frequency = new Map<string, number>()
  for (const document of documents) for (const term of new Set(document)) frequency.set(term, (frequency.get(term) ?? 0) + 1)
  const k1 = 1.2
  const b = 0.75
  return items
    .map((item, index) => {
      const document = documents[index]!
      let score = 0
      for (const term of terms) {
        const tf = document.filter((token) => token === term).length
        if (tf === 0) continue
        const df = frequency.get(term) ?? 0
        const idf = Math.log(1 + (items.length - df + 0.5) / (df + 0.5))
        score += idf * ((tf * (k1 + 1)) / (tf + k1 * (1 - b + (b * document.length) / average)))
      }
      return { item, score }
    })
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score || a.item.name.localeCompare(b.item.name))
    .slice(0, limit)
    .map(({ item: { text, source, ...item }, score }) => ({ ...item, score: Math.round(score * 100) / 100 }))
}

export interface PackEntry {
  kind: string
  name: string
  /** Traceable origin: file and line range, plus the hash of the excerpt. */
  source: { file: string; lines: [number, number]; sha: string }
  content: string
}

export interface ContextPack {
  query: string
  budgetTokens: number
  usedTokens: number
  entries: PackEntry[]
  omitted: { kind: string; name: string; file: string }[]
}

const estimateTokens = (text: string) => Math.ceil(text.length / 4)

function excerpt(item: SearchItem): { content: string; lines: [number, number] } | null {
  if (!item.source || !existsSync(item.source)) return null
  const lines = readFileSync(item.source, 'utf8').split('\n')
  if (item.kind === 'docs' || item.kind === 'decision' || item.kind === 'project-docs' || item.kind === 'conventions') {
    const start = (item.line ?? 1) - 1
    let end = lines.findIndex((line, index) => index > start && line.startsWith('## '))
    if (end === -1) end = lines.length
    return { content: lines.slice(start, end).join('\n').trim(), lines: [start + 1, end] }
  }
  if (lines.length <= 90) return { content: lines.join('\n').trimEnd(), lines: [1, lines.length] }
  const start = Math.max(0, (item.line ?? 1) - 6)
  const end = Math.min(lines.length, start + 70)
  return { content: lines.slice(start, end).join('\n'), lines: [start + 1, end] }
}

/**
 * Minimal sufficient context for a task: the best matching contracts, code and docs, with excerpts and
 * their origin, cut to a token budget. Conventions are always included first.
 */
export function buildPack(items: SearchItem[], query: string, budgetTokens = 6000): ContextPack {
  const ranked = search(items, query, 25)
  const byKey = new Map(items.map((item) => [`${item.kind}:${item.name}:${item.file}`, item]))
  const conventions = items.filter((item) => item.kind === 'conventions' && /rules|workflow/i.test(item.name))
  const chosen = [...conventions, ...ranked.map((result) => byKey.get(`${result.kind}:${result.name}:${result.file}`)!).filter(Boolean)]
  const seen = new Set<string>()
  const entries: PackEntry[] = []
  const omitted: ContextPack['omitted'] = []
  let used = 0
  for (const item of chosen) {
    const piece = excerpt(item)
    if (!piece) continue
    const key = `${item.source}:${piece.lines.join('-')}`
    if (seen.has(key)) continue
    seen.add(key)
    const cost = estimateTokens(piece.content) + 20
    if (used + cost > budgetTokens) {
      omitted.push({ kind: item.kind, name: item.name, file: item.file })
      continue
    }
    used += cost
    entries.push({ kind: item.kind, name: item.name, source: { file: item.file, lines: piece.lines, sha: hashContent(piece.content) }, content: piece.content })
  }
  return { query, budgetTokens, usedTokens: used, entries, omitted }
}
