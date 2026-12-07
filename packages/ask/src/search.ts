// Section search for a Markdown text: every `## ` heading starts a section. BM25 over a few hundred sections runs
// in the browser in under a millisecond, so there is no index to ship and no server to ask.

export interface Section {
  title: string
  body: string
}

export interface Hit extends Section {
  score: number
}

export interface SearchOptions {
  /** Words that carry no meaning in questions. Default: common English, Portuguese, Spanish, German, French, Italian and Russian words. */
  stopWords?: Iterable<string>
  /** Extra stop words merged on top of the built-in multilingual list. */
  extraStopWords?: Iterable<string>
  /** Query expansion merged on top of built-in cross-lingual technical synonyms (`{ price: 'pricing plan' }`). */
  synonyms?: Record<string, string>
  /** Tolerate typos (edit distance) and prefixes when a word has no exact match. Default: `true`. */
  fuzzy?: boolean
}

export interface SectionIndex {
  sections: Section[]
  search(query: string, limit?: number): Hit[]
}

const STOP_WORDS =
  'a an and are as at be by can do does for from how i if in is it its of on or so that the this to what when where which who why with you your ' +
  'o os as um uma uns umas de do da dos das e em no na nos nas para por com como que qual quais quando onde quem se eu meu minha seu sua ser esta este isso ' +
  'el la los las un una y en con que cual cuando donde quien es su del al ' +
  'der die das ein eine und oder in im an auf fur mit von zu wie was wer wo wann ist sind ' +
  'le la les un une des et ou dans sur pour avec par de du qui que quoi ou quand comment est sont ' +
  'il lo la i gli le un una e o in su per con da di che chi dove quando come sono ' +
  'и в во не что он на я с со как а то все она так его но да ты к у же вы за бы по только ее мне было вот от меня еще нет о из ему теперь когда'

const CJK_SPAN = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\u30FC]+/gu
const stem = (word: string) => (word.length > 4 && /^[a-z]+s$/.test(word) ? word.slice(0, -1) : word)

/** Built-in cross-lingual technical synonyms so non-English questions retrieve English documentation accurately. */
const DEFAULT_SYNONYMS: Record<string, string> = {
  // Versions & requirements (PT, ES, FR, DE, IT, RU, ZH, JA, KO)
  versao: 'version requirements supported',
  versoes: 'version requirements supported',
  versiones: 'version requirements supported',
  versione: 'version requirements supported',
  suportada: 'supported version requirements',
  suportado: 'supported version requirements',
  suportadas: 'supported version requirements',
  suporte: 'supported requirements',
  soportada: 'supported version requirements',
  soporte: 'supported requirements',
  requisito: 'requirements version',
  requisitos: 'requirements version',
  voraussetzungen: 'requirements version',
  unterstutzt: 'supported version requirements',
  версия: 'version requirements supported',
  版本: 'version requirements supported',
  バージョン: 'version requirements supported',
  버전: 'version requirements supported',
  // PostgreSQL & pgvector
  postgres: 'postgresql database',
  postgresql: 'postgresql database version',
  banco: 'database postgresql',
  dados: 'database postgresql',
  datenbank: 'database postgresql',
  数据库: 'database postgresql',
  データベース: 'database postgresql',
  pgvector: 'pgvector vector embeddings postgresql',
  vetor: 'pgvector vector embeddings',
  vetores: 'pgvector vector embeddings',
  vetorial: 'pgvector vector embeddings',
  vector: 'pgvector vector embeddings',
  embedding: 'pgvector vector embeddings semantic',
  embeddings: 'pgvector vector embeddings semantic',
  semantica: 'semantic embeddings pgvector',
  // Security, auth, tenancy & migrations
  seguranca: 'security rls tenant auth',
  seguridad: 'security rls tenant auth',
  sicherheit: 'security rls tenant auth',
  isolamento: 'isolation tenant rls',
  aislamiento: 'isolation tenant rls',
  inquilino: 'tenant tenancy rls',
  multitenant: 'multi-tenant tenant rls',
  autenticacao: 'auth authentication session oauth',
  autenticacion: 'auth authentication session oauth',
  login: 'auth session oauth',
  sessao: 'session cookie csrf',
  migracao: 'migration migrations sql',
  migracoes: 'migration migrations sql',
  migracion: 'migration migrations sql',
  // Setup, CLI, errors, ops & agents
  instalacao: 'install quickstart getting-started',
  instalar: 'install quickstart',
  comecar: 'getting-started quickstart',
  erro: 'error exit code diagnostic',
  erros: 'error exit code diagnostic',
  codigo: 'exit code diagnostic',
  saida: 'exit code',
  fila: 'queue job worker',
  filas: 'queue job worker',
  tarefa: 'job workflow task',
  agente: 'agent agents mcp',
  agentes: 'agent agents mcp',
  ferramenta: 'tool tools mcp',
  ferramentas: 'tool tools mcp',
  regra: 'rules agent',
  regras: 'rules agent',
  gancho: 'hooks hook agent',
  ganchos: 'hooks hook agent',
  subagente: 'subagents agent',
  subagentes: 'subagents agent',
  comentario: 'comments fellow-comments',
  comentarios: 'comments fellow-comments',
}

function buildStopSet(options: SearchOptions): Set<string> {
  const set = new Set(options.stopWords ?? STOP_WORDS.split(' '))
  if (options.extraStopWords) for (const word of options.extraStopWords) set.add(word)
  return set
}

function buildSynonyms(options: SearchOptions): Record<string, string> {
  return options.synonyms ? { ...DEFAULT_SYNONYMS, ...options.synonyms } : DEFAULT_SYNONYMS
}

export function tokenize(
  text: string,
  options: SearchOptions = {},
  stop: ReadonlySet<string> = buildStopSet(options),
  synonyms: Readonly<Record<string, string>> = buildSynonyms(options),
): string[] {
  const out: string[] = []
  for (const match of text.matchAll(CJK_SPAN)) {
    const span = match[0]!
    if (span.length <= 2) out.push(span)
    else for (let i = 0; i <= span.length - 2; i++) out.push(span.slice(i, i + 2))
    const cjkMore = synonyms[span]
    if (cjkMore) out.push(...cjkMore.split(' '))
  }
  const normalized = text.replace(/ß/g, 'ss').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
  const words = normalized.match(/[\p{Script=Latin}\p{Script=Cyrillic}\p{Script=Hangul}\p{Script=Devanagari}\p{M}0-9-]+/gu) ?? []
  for (const word of words) {
    if (stop.has(word) || word.length === 0) continue
    const base = stem(word)
    out.push(base)
    if (word.includes('-')) {
      for (const part of word.split('-')) {
        if (part.length >= 2 && !stop.has(part)) out.push(stem(part))
      }
    }
    const more = synonyms[word] ?? synonyms[base]
    if (more) {
      for (const extra of more.split(' ')) {
        if (extra && !stop.has(extra)) out.push(stem(extra))
      }
    }
  }
  return out
}

/** Splits a Markdown text on its `## ` headings. Text before the first one is not a section. */
export function parseSections(text: string): Section[] {
  return text
    .replace(/\r\n/g, '\n')
    .split(/\n(?=## )/)
    .filter((part) => part.startsWith('## '))
    .map((part) => {
      const end = part.indexOf('\n')
      return { title: part.slice(3, end === -1 ? undefined : end).trim(), body: end === -1 ? '' : part.slice(end + 1).trim() }
    })
}

/**
 * Bounded Damerau-Levenshtein distance (insert, delete, substitute, adjacent transposition).
 * Returns a value greater than `max` as soon as the strings cannot be within `max` edits.
 */
function editDistance(a: string, b: string, max: number): number {
  const m = a.length
  const n = b.length
  if (Math.abs(m - n) > max) return max + 1
  if (a === b) return 0
  const dp: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0))
  for (let i = 0; i <= m; i++) dp[i]![0] = i
  for (let j = 0; j <= n; j++) dp[0]![j] = j
  for (let i = 1; i <= m; i++) {
    let rowMin = max + 1
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1
      let cell = Math.min(dp[i - 1]![j]! + 1, dp[i]![j - 1]! + 1, dp[i - 1]![j - 1]! + cost)
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        cell = Math.min(cell, dp[i - 2]![j - 2]! + 1)
      }
      dp[i]![j] = cell
      if (cell < rowMin) rowMin = cell
    }
    if (rowMin > max) return max + 1
  }
  return dp[m]![n]!
}

interface Candidate {
  term: string
  weight: number
}

function expandTerm(term: string, frequency: ReadonlyMap<string, number>, vocabulary: readonly string[], fuzzy: boolean): Candidate[] {
  if (frequency.has(term)) return [{ term, weight: 1 }]
  if (!fuzzy || term.length < 3) return []
  const close: Candidate[] = []
  const distant: Candidate[] = []
  for (const candidate of vocabulary) {
    if (candidate.length >= 3 && (candidate.startsWith(term) || (candidate.length >= 5 && term.length - candidate.length <= 3 && term.startsWith(candidate)))) {
      close.push({ term: candidate, weight: 0.7 })
      continue
    }
    if (term.length < 4) continue
    const d1 = editDistance(term, candidate, 1)
    if (d1 === 1) {
      close.push({ term: candidate, weight: 0.6 })
      continue
    }
    if (close.length === 0 && term.length >= 6 && candidate.length >= 6 && editDistance(term, candidate, 2) === 2) {
      distant.push({ term: candidate, weight: 0.3 })
    }
  }
  return close.length > 0 ? close : distant
}

export function createIndex(source: string | Section[], options: SearchOptions = {}): SectionIndex {
  const stop = buildStopSet(options)
  const synonyms = buildSynonyms(options)
  const fuzzy = options.fuzzy ?? true
  const sections = typeof source === 'string' ? parseSections(source) : source
  // Index sections with exact words only (no query-time synonym bloat in docs); titles count twice.
  const emptySynonyms: Record<string, string> = {}
  const terms = sections.map((section) => tokenize(`${section.title} ${section.title} ${section.body}`, options, stop, emptySynonyms))
  const frequency = new Map<string, number>()
  const counts = terms.map((list) => {
    const map = new Map<string, number>()
    for (const term of list) map.set(term, (map.get(term) ?? 0) + 1)
    for (const term of map.keys()) frequency.set(term, (frequency.get(term) ?? 0) + 1)
    return map
  })
  const vocabulary = [...frequency.keys()]
  const count = sections.length
  const average = terms.reduce((sum, list) => sum + list.length, 0) / (count || 1)
  return {
    sections,
    search(query, limit = 5) {
      const wanted = [...new Set(tokenize(query, options, stop, synonyms))]
      const expanded = wanted.map((term) => expandTerm(term, frequency, vocabulary, fuzzy)).filter((candidates) => candidates.length > 0)
      if (expanded.length === 0) return []
      return sections
        .map((section, index) => {
          const list = terms[index]!
          const freq = counts[index]!
          let score = 0
          for (const candidates of expanded) {
            let best = 0
            for (const { term, weight } of candidates) {
              const found = freq.get(term) ?? 0
              if (!found) continue
              const documents = frequency.get(term) ?? 0
              const idf = Math.log(1 + (count - documents + 0.5) / (documents + 0.5))
              const termScore = ((idf * (found * 2.2)) / (found + 1.2 * (0.25 + (0.75 * list.length) / average))) * weight
              if (termScore > best) best = termScore
            }
            score += best
          }
          return { ...section, score }
        })
        .filter((hit) => hit.score > 0)
        .sort((a, b) => b.score - a.score)
        .slice(0, limit)
    },
  }
}
