// Translates the text of the page in place with the browser's Translator API (on device), and puts it back.

interface TranslatorSession {
  translate(text: string): Promise<string>
}
interface TranslatorApi {
  availability(options: { sourceLanguage: string; targetLanguage: string }): Promise<string>
  create(options: unknown): Promise<TranslatorSession>
}

export interface PageTranslatorOptions {
  /** Language the page is written in. Default: `<html lang>`, or `en`. */
  from?: string
  /** Language to translate to. Default: the browser's language. */
  to?: string
  /** Elements whose text is translated. Default: `<main>`, or `<body>`. */
  roots?: () => Element[]
  /** Selector of what must stay as written. Default: code, form fields and `[translate="no"]`. */
  skip?: string
}

export interface PageTranslator {
  from: string
  to: string
  /** The target language in its own words ("português"). */
  languageName: string
  /** True when the languages differ and the browser can translate between them (possibly after a download). */
  available(): Promise<boolean>
  readonly translated: boolean
  translate(onProgress?: (downloaded: number) => void): Promise<void>
  restore(): void
}

const DEFAULT_SKIP = 'code, pre, kbd, samp, script, style, svg, textarea, input, [translate="no"], .notranslate, fellow-ask'
const primary = (tag: string) => tag.toLowerCase().split('-')[0]!

export function createPageTranslator(options: PageTranslatorOptions = {}): PageTranslator {
  const from = primary(options.from ?? (document.documentElement.lang || 'en'))
  const to = primary(options.to ?? navigator.language ?? 'en')
  const skip = options.skip ?? DEFAULT_SKIP
  const roots = options.roots ?? (() => [document.querySelector('main') ?? document.body])
  const api = (globalThis as { Translator?: TranslatorApi }).Translator
  const originals = new Map<Text, string>()
  let session: TranslatorSession | null = null
  let translated = false
  let languageName = to
  try {
    languageName = new Intl.DisplayNames([to], { type: 'language' }).of(to) ?? to
  } catch {
    // keep the code
  }

  function textNodes(): Text[] {
    const nodes: Text[] = []
    for (const root of roots()) {
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
        acceptNode(node) {
          if ((node.nodeValue ?? '').trim().length < 2) return NodeFilter.FILTER_REJECT
          return node.parentElement?.closest(skip) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT
        },
      })
      while (walker.nextNode()) nodes.push(walker.currentNode as Text)
    }
    return nodes
  }

  return {
    from,
    to,
    languageName,
    get translated() {
      return translated
    },
    async available() {
      if (!api || from === to) return false
      try {
        const state = await Promise.race([api.availability({ sourceLanguage: from, targetLanguage: to }), new Promise<string>((resolve) => setTimeout(() => resolve('unavailable'), 5000))])
        return ['available', 'downloadable', 'downloading'].includes(state)
      } catch {
        return false
      }
    },
    async translate(onProgress) {
      if (!api) throw new Error('This browser has no Translator API.')
      session ??= await api.create({
        sourceLanguage: from,
        targetLanguage: to,
        monitor(monitor: { addEventListener(type: 'downloadprogress', listener: (event: { loaded: number }) => void): void }) {
          monitor.addEventListener('downloadprogress', (event) => onProgress?.(event.loaded))
        },
      })
      for (const node of textNodes()) {
        if (!originals.has(node)) originals.set(node, node.nodeValue ?? '')
        const original = originals.get(node)!
        const lead = /^\s*/.exec(original)![0]
        const trail = /\s*$/.exec(original)![0]
        node.nodeValue = lead + (await session.translate(original.trim())) + trail
      }
      translated = true
      document.documentElement.lang = to
    },
    restore() {
      originals.forEach((value, node) => (node.nodeValue = value))
      translated = false
      document.documentElement.lang = from
    },
  }
}
