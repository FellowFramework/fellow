import { createIndex, type Hit, type SearchOptions, type SectionIndex } from './search'

// The built-in AI APIs of the browser (Chrome): https://developer.chrome.com/docs/ai/built-in-apis
interface LanguageModelSession {
  promptStreaming(input: string): AsyncIterable<string>
  destroy?(): void
}
interface LanguageModelApi {
  availability(options?: unknown): Promise<string>
  create(options?: unknown): Promise<LanguageModelSession>
}
interface DownloadMonitor {
  addEventListener(type: 'downloadprogress', listener: (event: { loaded: number }) => void): void
}

export interface AskOptions extends SearchOptions {
  /** URL of the Markdown text, or a function that returns it. Default: `/__fellow/knowledge.txt`. */
  source?: string | (() => string | Promise<string>)
  /** What the text is about, used in the instruction given to the model. Default: "this application". */
  subject?: string
  /** Languages of the text and of the answers (BCP 47). Default: `['en']`. */
  languages?: string[]
  /** Replaces the instruction given to the on-device model. */
  instruction?: string
  /** Sections given to the model, and shown when there is none. Default: 3. */
  limit?: number
  /** For a protected source: `(url) => fetch(url, { headers: { authorization } })`. Default: `fetch` with the session cookie. */
  fetch?: (url: string) => Promise<Response>
}

export type AskStatus = { state: 'searching' } | { state: 'loading-model' } | { state: 'downloading-model'; progress: number } | { state: 'answering'; text: string }

export interface AskResult {
  /** `model`: written by the on-device model. `passages`: no model, the sections are the answer. `none`: nothing matches. `unavailable`: the text could not be loaded. */
  mode: 'model' | 'passages' | 'none' | 'unavailable'
  text: string
  hits: Hit[]
  /** Why the model did not answer, when it did not. */
  reason?: 'no-model' | 'model-failed'
}

export interface Ask {
  /** Loads and indexes the text once. Null when it cannot be loaded (offline, 401, 404). */
  load(): Promise<SectionIndex | null>
  search(query: string, limit?: number): Promise<Hit[]>
  /** State of the built-in model: `available`, `downloadable`, `downloading`, `unavailable` or `missing`. */
  model(): Promise<string>
  ask(question: string, onStatus?: (status: AskStatus) => void): Promise<AskResult>
  /** Releases the model session. */
  destroy(): void
}

export const DEFAULT_SOURCE = '/__fellow/knowledge.txt'

const builtIn = (): LanguageModelApi | undefined => (globalThis as { LanguageModel?: LanguageModelApi }).LanguageModel

/** A browser API that never answers must not block the page. */
const within = <T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> =>
  Promise.race([promise, new Promise<T>((resolve) => setTimeout(() => resolve(fallback), ms))])

export function createAsk(options: AskOptions = {}): Ask {
  const source = options.source ?? DEFAULT_SOURCE
  const languages = options.languages ?? ['en']
  const io = [{ type: 'text', languages }]
  const limit = options.limit ?? 3
  const where = typeof source === 'string' ? ` and point to ${source}` : ''
  const instruction =
    options.instruction ??
    `You answer questions about ${options.subject ?? 'this application'}, using only the context you are given. If the context does not contain the answer, say that it is not covered${where}. Never invent commands, numbers or features. Be brief: at most five sentences. Reply in the language of the question.`

  let index: Promise<SectionIndex | null> | undefined
  let session: LanguageModelSession | null = null

  const load = () =>
    (index ??= (async () => {
      const text =
        typeof source === 'function'
          ? await source()
          : await (options.fetch ?? ((url: string) => fetch(url, { credentials: 'same-origin' })))(source).then((response) => {
              if (!response.ok) throw new Error(`${source}: ${response.status}`)
              return response.text()
            })
      return createIndex(text, options)
    })().catch(() => {
      index = undefined // a later sign-in or a network that came back may succeed
      return null
    }))

  const model = async () => {
    const api = builtIn()
    if (!api) return 'missing'
    try {
      return await within(api.availability({ expectedInputs: io, expectedOutputs: io }), 5000, 'unknown')
    } catch {
      return 'unavailable'
    }
  }

  return {
    load,
    model,
    async search(query, max = limit) {
      return (await load())?.search(query, max) ?? []
    },
    async ask(question, onStatus) {
      onStatus?.({ state: 'searching' })
      const sections = await load()
      if (!sections) return { mode: 'unavailable', text: '', hits: [] }
      const hits = sections.search(question, limit)
      if (!hits.length) return { mode: 'none', text: '', hits }
      const api = builtIn()
      if (!api || !['available', 'downloadable', 'downloading'].includes(await model())) return { mode: 'passages', text: '', hits, reason: 'no-model' }
      try {
        if (!session) {
          onStatus?.({ state: 'loading-model' })
          session = await api.create({
            expectedInputs: io,
            expectedOutputs: io,
            initialPrompts: [{ role: 'system', content: instruction }],
            monitor(monitor: DownloadMonitor) {
              monitor.addEventListener('downloadprogress', (event) => onStatus?.({ state: 'downloading-model', progress: event.loaded }))
            },
          })
        }
        const context = hits.map((hit) => `## ${hit.title}\n${hit.body.slice(0, 2400)}`).join('\n\n')
        let text = ''
        for await (const chunk of session.promptStreaming(`Context:\n${context}\n\nQuestion: ${question}`)) {
          text = text && chunk.startsWith(text) ? chunk : text + chunk // browsers stream either the delta or the whole text so far
          onStatus?.({ state: 'answering', text })
        }
        return { mode: 'model', text, hits }
      } catch (cause) {
        console.warn('[fellow-ask] on-device model', cause)
        session = null
        return { mode: 'passages', text: '', hits, reason: 'model-failed' }
      }
    },
    destroy() {
      session?.destroy?.()
      session = null
    },
  }
}
