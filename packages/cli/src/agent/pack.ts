import { DOCS, isCode, key, rank, type Ranked } from './rank'
import type { SearchItem } from './search'
import { hashContent } from './snapshot'

export interface PackEntry {
  kind: string
  name: string
  /** Where it came from. `lines` goes from the first to the last line shown; `ranges` says which, when some were left out. */
  source: { file: string; lines: [number, number]; ranges?: [number, number][]; sha: string }
  /** Why a file that does not have the words is here: `imported-by <name>`, `imports <name>` or `contract-link <name>`. */
  reason?: string
  /** What the file exports, when it is not shown whole. */
  symbols?: string[]
  content: string
}

export interface ContextPack {
  query: string
  budgetTokens: number
  usedTokens: number
  entries: PackEntry[]
  /** Named and not shown: the files that came next, the tests of the ones above and the sections of the docs on the subject. */
  omitted: { kind: string; name: string; file: string }[]
}

const AROUND = 3 // lines shown on each side of one that has the words
const NEAR = 15 // lines a place is judged by
const SHARES = [0.1, 0.08, 0.07, 0.06, 0.05] // of the budget, for the first file, the second, and so on; the last is for the rest
const LEAST = 150 // tokens a file gets when the budget is small
const NAMED = 0.08 // of the budget, for what is only named

/** The places of a file that say the most about the request, up to a price in characters. The whole file, when it fits. */
function places({ lines, words }: Ranked, worth: Map<string, number>, price: number, priceOf: (line: string) => number): [number, number][] {
  const prices = lines.map(priceOf)
  if (prices.reduce((sum, cost) => sum + cost, 0) <= price) return [[1, lines.length]]
  const found = words.map((line) => new Set(line.map(key).filter((word) => worth.has(word))))
  const sum = (set: Set<string>) => [...set].reduce((total, word) => total + worth.get(word)!, 0)
  const value = found.map((set, index) => {
    if (set.size === 0) return 0
    const around = new Set<string>()
    for (let line = Math.max(0, index - NEAR); line <= Math.min(lines.length - 1, index + NEAR); line++) for (const word of found[line]!) around.add(word)
    return sum(around) + sum(set) / 2
  })
  const order = value.map((_, index) => index).filter((index) => value[index]! > 0).sort((a, b) => value[b]! - value[a]! || a - b)
  // Here because of what it is tied to, without any of the words: it is shown from the beginning.
  if (order.length === 0) order.push(0)
  const shown = new Uint8Array(lines.length)
  let used = 0
  for (const index of order) {
    const [from, to] = [Math.max(0, index - AROUND), Math.min(lines.length - 1, index + AROUND)]
    let cost = 0
    for (let line = from; line <= to; line++) if (!shown[line]) cost += prices[line]!
    if (used + cost > price) continue
    used += cost
    shown.fill(1, from, to + 1)
  }
  const ranges: [number, number][] = []
  shown.forEach((on, index) => {
    if (!on) return
    const last = ranges.at(-1)
    // Up to two lines left out between two places cost less than saying so.
    if (last && index + 1 - last[1] <= 3) last[1] = index + 1
    else ranges.push([index + 1, index + 1])
  })
  return ranges
}

/** One entry for each file: the places, with the number of the line where each one begins. */
function entryOf(file: Ranked, ranges: [number, number][]): PackEntry {
  const whole = ranges.length === 1 && ranges[0]![0] === 1 && ranges[0]![1] === file.lines.length
  const content = ranges.length === 1 ? file.lines.slice(ranges[0]![0] - 1, ranges[0]![1]).join('\n') : ranges.map(([from, to]) => `@@ ${from}\n${file.lines.slice(from - 1, to).join('\n')}`).join('\n')
  const { kind, name, symbols } = file.items[0]!
  return {
    kind,
    name,
    source: { file: file.file, lines: [ranges[0]![0], ranges.at(-1)![1]], ...(ranges.length > 1 ? { ranges } : {}), sha: hashContent(content) },
    ...(file.reason ? { reason: file.reason } : {}),
    ...(!whole && symbols?.length ? { symbols: symbols.slice(0, 8) } : {}),
    content,
  }
}

/** How an entry is printed without `--json`. */
export const headOf = ({ kind, name, source, reason }: PackEntry) =>
  `${kind} ${name} · ${source.file}:${(source.ranges ?? [source.lines]).map((range) => range.join('-')).join(',')}${reason ? ` · ${reason}` : ''}`

/** What the agent pays. In JSON a quote takes two characters, and so does the end of a line. */
const PRICE = {
  text: { line: (line: string) => line.length + 1, entry: (entry: PackEntry) => headOf(entry).length + entry.content.length + 6, name: (item: { kind: string; name: string; file: string }) => item.name.length + item.file.length + 18 },
  json: { line: (line: string) => JSON.stringify(line).length, entry: (entry: PackEntry) => JSON.stringify(entry).length + 1, name: (item: object) => JSON.stringify(item).length + 1 },
}

/**
 * The code a request is about, cut to a number of tokens: from each file, the places that have the words of the request.
 * The instructions of the project are not here, because an agent already has them. Tests and documentation are named.
 */
export function buildPack(items: SearchItem[], query: string, budgetTokens = 6000, format: 'text' | 'json' = 'json'): ContextPack {
  const { ranked, worth } = rank(items, query)
  const code = ranked.filter((unit) => isCode(unit.items[0]!))
  const price = PRICE[format]
  // Four characters to a token.
  const budget = budgetTokens * 4
  const entries: PackEntry[] = []
  const next: Ranked[] = []
  let used = 0
  for (const file of code) {
    const left = Math.min(Math.max(SHARES[Math.min(entries.length, SHARES.length - 1)]! * budget, LEAST * 4), budget * (1 - NAMED) - used) - price.entry(entryOf(file, [[1, 0]]))
    const ranges = left > 0 ? places(file, worth, left, price.line) : []
    if (ranges.length === 0) {
      next.push(file)
      continue
    }
    const entry = entryOf(file, ranges)
    used += price.entry(entry)
    entries.push(entry)
  }

  const omitted: ContextPack['omitted'] = []
  const name = (list: SearchItem[], most: number) => {
    for (const { kind, name, file } of list.slice(0, most)) {
      const cost = price.name({ kind, name, file })
      if (used + cost > budget) return
      used += cost
      omitted.push({ kind, name, file })
    }
  }
  const shown = new Set(entries.map((entry) => entry.source.file))
  const tests = new Set(code.filter((file) => shown.has(file.file)).flatMap((file) => file.items.flatMap((item) => item.links ?? [])))
  name(items.filter((item) => item.kind === 'test' && tests.has(item.file)), 4)
  name(ranked.map((unit) => unit.items[0]!).filter((item) => DOCS.has(item.kind) && item.kind !== 'conventions'), 3)
  name(next.map((file) => file.items[0]!), 12)
  return { query, budgetTokens, usedTokens: Math.ceil(used / 4), entries, omitted }
}
