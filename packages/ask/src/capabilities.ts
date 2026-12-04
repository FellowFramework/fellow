import { hasWebMcp } from './tools'

/** Availability state of a browser built-in AI API. */
export type CapabilityState = 'available' | 'downloadable' | 'downloading' | 'unavailable' | 'missing' | 'unknown'

export interface CapabilitiesOptions {
  /** Languages expected for the built-in language model (BCP 47). Default: `['en']`. */
  languages?: string[]
  /** Source language for the Translator check. Default: `<html lang>`, or `'en'`. */
  from?: string
  /** Target language for the Translator check. Default: the browser's language (or `'es'` when it matches `from`). */
  to?: string
  /** Timeout per check in milliseconds so a stalled browser API never blocks the page. Default: 5000. */
  timeoutMs?: number
}

export interface BrowserCapabilities {
  /** True where the browser offers WebMCP (`document.modelContext` or `navigator.modelContext`). */
  webmcp: boolean
  /** State of the Prompt API (`LanguageModel`). */
  prompt: CapabilityState
  /** State of the Translator API (`Translator`) for the probed language pair. */
  translator: CapabilityState
  /** State of the Summarizer API (`Summarizer`). */
  summarizer: CapabilityState
  /** State of the Language Detector API (`LanguageDetector`). */
  detector: CapabilityState
}

interface AvailabilityApi {
  availability?(options?: unknown): Promise<string>
}

const KNOWN_STATES = new Set<string>(['available', 'downloadable', 'downloading', 'unavailable'])
const primary = (tag: string) => tag.toLowerCase().split('-')[0]!

/** Races a browser API call against a timeout and clears the timer on completion. */
export async function within<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<T>((resolve) => {
        timer = setTimeout(() => resolve(fallback), ms)
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

async function probeApi(name: string, options: unknown, timeoutMs: number): Promise<CapabilityState> {
  const api = (globalThis as Record<string, unknown>)[name] as AvailabilityApi | undefined
  if (!api || typeof api.availability !== 'function') return 'missing'
  try {
    const state = await within(api.availability(options), timeoutMs, 'unknown')
    return KNOWN_STATES.has(state) ? (state as CapabilityState) : 'unknown'
  } catch {
    return 'unavailable'
  }
}

/**
 * Reports what built-in AI and agent APIs this browser offers: WebMCP (`document.modelContext`),
 * Prompt API (`LanguageModel`), Translator, Summarizer and LanguageDetector. Never throws and never
 * hangs on a stalled API; safe to call outside a browser (reports `false` / `'missing'`).
 */
export async function capabilities(options: CapabilitiesOptions = {}): Promise<BrowserCapabilities> {
  const timeoutMs = options.timeoutMs ?? 5000
  const languages = options.languages ?? ['en']
  const io = [{ type: 'text', languages }]
  const docLang = typeof document !== 'undefined' ? document.documentElement?.lang : undefined
  const navLang = typeof navigator !== 'undefined' ? navigator.language : undefined
  const from = primary(options.from || docLang || 'en')
  const rawTo = primary(options.to || navLang || 'en')
  const to = !options.to && rawTo === from ? (from === 'en' ? 'es' : 'en') : rawTo

  const [prompt, translator, summarizer, detector] = await Promise.all([
    probeApi('LanguageModel', { expectedInputs: io, expectedOutputs: io }, timeoutMs),
    probeApi('Translator', { sourceLanguage: from, targetLanguage: to }, timeoutMs),
    probeApi('Summarizer', undefined, timeoutMs),
    probeApi('LanguageDetector', undefined, timeoutMs),
  ])

  return { webmcp: hasWebMcp(), prompt, translator, summarizer, detector }
}
