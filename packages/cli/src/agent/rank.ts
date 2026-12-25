import { existsSync, readFileSync } from 'node:fs'
import { synonymsOf, tokenize, type SearchItem, type SearchResult } from './search'

/** The numbers below were chosen on real changes of four applications, and checked on others (ADR 0055). */
const WORD = 7 // letters compared: "assinar" finds "assinaram", and "processo" does not find "procura"
const SYNONYM = 0.3 // of a word the project has; the translation of one it does not have counts as the word
const LINKED = 0.3
const NAME = 3
const CONTRACT = 1.5
const K1 = 1.2
const B = 0.6

/** What is read as documentation, by section. */
export const DOCS = new Set(['docs', 'decision', 'project-docs', 'conventions'])

// Words that say nothing about the subject, in the languages requests are written in.
const STOP = new Set(
  (
    'a o as os um uma uns umas de do da dos das em no na nos nas e ou que com sem por para pelo pela pelos pelas ao aos se sua seu suas seus mais menos ja nao so ate quando como sao foi ser ter tem este esta esse essa isso isto ele ela eles elas cada todo toda todos todas entre sobre antes depois agora aqui mesmo tambem muito pode vai via outro outra outros outras qual quais quem onde ' +
    'the an and of in to for from with without on at by is are was be been it its this that these those not no than then when what which who into over also only more less can will should must ' +
    'el la los las del y con sin para una pero este esta le les des et ou dans pour avec sans sur est sont der die das und oder mit ohne fur auf ist sind den dem ein eine il lo gli di della con senza per che non piu ' +
    'fix feat docs chore refactor test style perf build ci'
  ).split(' '),
)

/** Text as words, with the ones inside an identifier apart. Only what has other alphabets needs the slower reading. */
function wordsOf(text: string): string[] {
  if (/[^\u0000-\u024f\u2000-\u206f]/.test(text)) return tokenize(text)
  return text
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((word) => word.length > 1)
}

/** The part of a word that is compared. */
export const key = (word: string) => (word.length > WORD ? word.slice(0, WORD) : word)

/** A file of code with everything Fellow knows of it, or one section of the documentation, or one file of tests. */
export interface Ranked {
  file: string
  items: SearchItem[]
  /** Of a file of code. */
  lines: string[]
  words: string[][]
  score: number
  /** Why it is here without having the words: what it is tied to. */
  reason?: string
}

export const isCode = (item: SearchItem) => !!item.source && !DOCS.has(item.kind) && item.kind !== 'test'

function read(items: SearchItem[]): Ranked[] {
  const files = new Map<string, Ranked>()
  const units: Ranked[] = []
  for (const item of items) {
    const known = isCode(item) ? files.get(item.file) : undefined
    if (known) {
      known.items.push(item)
      continue
    }
    const lines = isCode(item) && existsSync(item.source!) ? readFileSync(item.source!, 'utf8').trimEnd().split('\n') : []
    const unit: Ranked = { file: item.file, items: [item], lines, words: lines.length ? lines.map(wordsOf) : [wordsOf(item.text)], score: 0 }
    units.push(unit)
    if (isCode(item)) files.set(item.file, unit)
  }
  return units
}

/**
 * What a request is about, best first: BM25 over the names, the contracts and the whole content, plus a part of the score of
 * what a file is tied to. `worth` says how much each word of the request counts here: a rare one more than a common one.
 */
export function rank(items: SearchItem[], query: string): { ranked: Ranked[]; worth: Map<string, number> } {
  const matters = (word: string) => (word.length > 2 || /[^a-z0-9]/.test(word)) && !STOP.has(word)
  const asked = wordsOf(query).filter(matters)
  const worth = new Map<string, number>()
  if (asked.length === 0) return { ranked: [], worth }

  const units = read(items)
  const weights = new Map(asked.map((word) => [key(word), 1]))
  const known = new Set(units.flatMap(({ words }) => words.flatMap((line) => line.map(key).filter((word) => weights.has(word)))))
  for (const word of asked) {
    for (const synonym of tokenize(word).flatMap(synonymsOf)) {
      if (matters(synonym)) weights.set(key(synonym), Math.max(weights.get(key(synonym)) ?? 0, known.has(key(word)) ? SYNONYM : 1))
    }
  }
  const counts = units.map(({ file, items, words }) => {
    const count = new Map<string, number>()
    const add = (list: string[], weight: number) => {
      for (const word of list) {
        const at = key(word)
        if (weights.has(at)) count.set(at, (count.get(at) ?? 0) + weight)
      }
    }
    if (isCode(items[0]!)) add(wordsOf(file.replace(/^modules\/|^src\/|\.\w+$/g, ' ')), NAME)
    else add(wordsOf(items[0]!.name), NAME)
    add(wordsOf(items.map((item) => `${item.name} ${item.summary}`).join(' ')), CONTRACT)
    for (const line of words) add(line, 1)
    return count
  })
  const sizes = units.map(({ words }) => words.reduce((sum, line) => sum + line.length, 0))
  const average = Math.max(1, sizes.reduce((sum, size) => sum + size, 0) / Math.max(1, sizes.length))
  for (const [word, weight] of weights) {
    const having = counts.filter((count) => count.has(word)).length
    if (having) worth.set(word, weight * Math.log(1 + (units.length - having + 0.5) / (having + 0.5)))
  }
  const own = counts.map((count, index) => {
    let score = 0
    for (const [word, times] of count) score += worth.get(word)! * ((times * (K1 + 1)) / (times + K1 * (1 - B + (B * sizes[index]!) / average)))
    return score
  })

  const at = new Map(units.flatMap((unit, index) => (isCode(unit.items[0]!) ? [[unit.file, index] as const] : [])))
  const tied = new Map<number, { score: number; reason: string }>()
  const tie = (from: number, target: string, reason: string, back: string) => {
    const to = at.get(target)
    if (to === undefined || to === from) return
    const name = (index: number) => units[index]!.items[0]!.name
    if (own[from]! > (tied.get(to)?.score ?? 0)) tied.set(to, { score: own[from]!, reason: `${reason} ${name(from)}` })
    if (own[to]! > (tied.get(from)?.score ?? 0)) tied.set(from, { score: own[to]!, reason: `${back} ${name(to)}` })
  }
  for (const index of at.values()) {
    for (const item of units[index]!.items) {
      for (const target of item.imports ?? []) tie(index, target, 'imported-by', 'imports')
      for (const target of item.links ?? []) tie(index, target, 'contract-link', 'contract-link')
    }
  }
  units.forEach((unit, index) => {
    const other = tied.get(index)
    unit.score = own[index]! + LINKED * (other?.score ?? 0)
    if (other && own[index]! < LINKED * other.score) unit.reason = other.reason
  })
  return { ranked: units.filter((unit) => unit.score > 0).sort((a, b) => b.score - a.score || a.items[0]!.name.localeCompare(b.items[0]!.name)), worth }
}

/** The contract or export of a file that has the most of the request in its name. */
function bestOf(unit: Ranked, worth: Map<string, number>): SearchItem {
  const value = (item: SearchItem) => [...new Set(wordsOf(`${item.name} ${item.summary}`).map(key))].reduce((sum, word) => sum + (worth.get(word) ?? 0), 0)
  return unit.items.reduce((best, item) => (value(item) > value(best) ? item : best))
}

/** The best results for a request: the code first, and then at most one in five from the tests and one in five from the documentation. */
export function search(items: SearchItem[], query: string, limit = 10): SearchResult[] {
  const { ranked, worth } = rank(items, query)
  const groups: [code: Ranked[], tests: Ranked[], docs: Ranked[]] = [[], [], []]
  for (const unit of ranked) groups[DOCS.has(unit.items[0]!.kind) ? 2 : unit.items[0]!.kind === 'test' ? 1 : 0].push(unit)
  const [code, tests, docs] = groups
  const some = Math.ceil(limit / 5)
  // Where there is little code on the subject, the others take its place.
  const forDocs = Math.min(docs.length, Math.max(some, limit - code.length - Math.min(some, tests.length)))
  const forTests = Math.min(tests.length, Math.max(some, limit - code.length - forDocs))
  const chosen = [...code.slice(0, Math.max(0, limit - forDocs - forTests)), ...tests.slice(0, forTests), ...docs.slice(0, forDocs)].slice(0, limit)
  return chosen.map((unit) => {
    const { text, source, ...item } = bestOf(unit, worth)
    return { ...item, score: Math.round(unit.score * 100) / 100 }
  })
}
