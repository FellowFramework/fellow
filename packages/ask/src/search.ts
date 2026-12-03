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
  /** Words that carry no meaning in questions. Default: common English, Portuguese and Spanish words. */
  stopWords?: Iterable<string>
  /** Query expansion: a word, and the words it should also match (`{ price: 'pricing plan' }`). */
  synonyms?: Record<string, string>
}

export interface SectionIndex {
  sections: Section[]
  search(query: string, limit?: number): Hit[]
}

const STOP_WORDS =
  'a an and are as at be by can do does for from how i if in is it its of on or so that the this to what when where which who why with you your ' +
  'o os as um uma uns umas de do da dos das e em no na nos nas para por com como que qual quais quando onde quem se eu meu minha seu sua ser esta este isso ' +
  'el la los las un una y en con que cual cuando donde quien es su del al'

export function tokenize(text: string, options: SearchOptions = {}, stop: ReadonlySet<string> = new Set(options.stopWords ?? STOP_WORDS.split(' '))): string[] {
  const words = text.toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').match(/[a-z0-9-]+/g) ?? []
  return words.flatMap((word) => {
    if (stop.has(word)) return []
    const base = word.length > 4 && word.endsWith('s') ? word.slice(0, -1) : word
    const more = options.synonyms?.[word]
    return more ? [base, ...more.split(' ')] : [base]
  })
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

export function createIndex(text: string, options: SearchOptions = {}): SectionIndex {
  const stop = new Set(options.stopWords ?? STOP_WORDS.split(' '))
  const sections = parseSections(text)
  // The title counts twice: a section named after the question is the best answer.
  const terms = sections.map((section) => tokenize(`${section.title} ${section.title} ${section.body}`, options, stop))
  const frequency = new Map<string, number>()
  for (const list of terms) for (const term of new Set(list)) frequency.set(term, (frequency.get(term) ?? 0) + 1)
  const count = sections.length
  const average = terms.reduce((sum, list) => sum + list.length, 0) / (count || 1)
  return {
    sections,
    search(query, limit = 3) {
      const wanted = [...new Set(tokenize(query, options, stop))]
      return sections
        .map((section, index) => {
          const list = terms[index]!
          let score = 0
          for (const term of wanted) {
            const found = list.reduce((sum, value) => sum + (value === term ? 1 : 0), 0)
            if (!found) continue
            const documents = frequency.get(term) ?? 0
            const idf = Math.log(1 + (count - documents + 0.5) / (documents + 0.5))
            score += (idf * (found * 2.2)) / (found + 1.2 * (0.25 + (0.75 * list.length) / average))
          }
          return { ...section, score }
        })
        .filter((hit) => hit.score > 0)
        .sort((a, b) => b.score - a.score)
        .slice(0, limit)
    },
  }
}
