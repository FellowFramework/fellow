import { createAsk, DEFAULT_SOURCE, type Ask, type AskOptions, type AskResult } from './ask'
import { labelsFor, type AskLabels } from './labels'
import { isSafeUrl, type Hit } from './search'
import { registerSearchTool } from './tools'

// <fellow-ask>: a question box answered from a Markdown text, on the user's device. A custom element, so it is the
// same tag in Vue, Astro, React or plain HTML. Styled from outside with CSS custom properties and ::part().
const STYLE = `
:host { display: block; font: inherit; color: inherit; }
form { display: flex; gap: var(--fellow-ask-gap, .5rem); }
label { display: block; font-size: .8em; opacity: .7; margin-bottom: .4rem; }
input { flex: 1; min-width: 0; font: inherit; color: inherit; padding: .7em .9em; border-radius: var(--fellow-ask-radius, .6rem); border: 1px solid var(--fellow-ask-border, color-mix(in srgb, currentColor 22%, transparent)); background: var(--fellow-ask-field, transparent); }
button { font: inherit; cursor: pointer; border-radius: var(--fellow-ask-radius, .6rem); }
button[type=submit] { padding: .7em 1.2em; font-weight: 600; border: 0; color: var(--fellow-ask-accent-text, Canvas); background: var(--fellow-ask-accent, CanvasText); }
.suggestions { display: flex; flex-wrap: wrap; gap: .4rem; margin-top: .7rem; }
.suggestions:empty { display: none; }
.suggestions button { padding: .35em .8em; font-size: .85em; color: inherit; background: transparent; border: 1px solid var(--fellow-ask-border, color-mix(in srgb, currentColor 22%, transparent)); border-radius: 999px; }
.answer { margin-top: .9rem; line-height: 1.55; }
.answer:empty { display: none; }
.answer p { margin: 0 0 .6em; white-space: pre-wrap; }
.meta, .status { font-size: .8em; opacity: .7; }
.source { font-size: .8em; font-weight: 600; margin-bottom: .2em !important; }
.source a { color: inherit; text-decoration: none; border-bottom: 1px solid color-mix(in srgb, currentColor 35%, transparent); }
.source a:hover { color: var(--fellow-ask-accent, currentColor); border-bottom-color: currentColor; }
.source a::after { content: ' \\2192'; opacity: .7; }
.meta a { color: inherit; text-decoration: underline; text-underline-offset: 2px; }
.meta a:hover { color: var(--fellow-ask-accent, currentColor); }
`

export interface AskAnswerDetail extends AskResult {
  question: string
}

export interface AskNavigateDetail {
  url: string
  title: string
}

export class FellowAskElement extends HTMLElement {
  static observedAttributes = ['source', 'subject', 'lang', 'suggestions', 'placeholder', 'button']

  /** Any `createAsk` option: synonyms, a `fetch` that sends a bearer token, the instruction for the model. */
  options: AskOptions = {}
  #labels: Partial<AskLabels> = {}
  #ask: Ask | null = null
  #root: ShadowRoot
  #ready = false

  constructor() {
    super()
    this.#root = this.attachShadow({ mode: 'open' })
  }

  /** Texts of the element; unset keys follow the `lang` attribute (en, pt, es), then `<html lang>`. */
  get labels(): AskLabels {
    const own: Partial<AskLabels> = { ...this.#labels }
    if (this.hasAttribute('placeholder')) own.placeholder = this.getAttribute('placeholder')!
    if (this.hasAttribute('button')) own.submit = this.getAttribute('button')!
    return labelsFor(this.#language(), own)
  }
  set labels(value: Partial<AskLabels>) {
    this.#labels = value
    if (this.#ready) this.#render()
  }

  /** The engine behind the element: `search`, `ask`, `model`. */
  get engine(): Ask {
    return (this.#ask ??= createAsk({
      source: this.getAttribute('source') ?? DEFAULT_SOURCE,
      subject: this.getAttribute('subject') ?? undefined,
      languages: [this.#language()],
      limit: Number(this.getAttribute('limit')) || undefined,
      ...this.options,
    }))
  }

  #language(): string {
    return (this.getAttribute('lang') || document.documentElement.lang || 'en').toLowerCase().split('-')[0]!
  }

  connectedCallback(): void {
    this.#ready = true
    this.#render()
    // Agent first: unless told otherwise, the same search is offered to the agent in the browser (WebMCP).
    if (this.getAttribute('tools') !== 'off') {
      const source = this.getAttribute('source') ?? DEFAULT_SOURCE
      void registerSearchTool(this.engine, {
        name: this.getAttribute('tool-name') ?? undefined,
        source: new URL(source, location.href).href,
        onUse: (query) => this.dispatchEvent(new CustomEvent('fellow-ask-tool', { detail: { query }, bubbles: true, composed: true })),
      })
    }
  }

  disconnectedCallback(): void {
    this.#ask?.destroy()
  }

  attributeChangedCallback(name: string): void {
    if (name === 'source' || name === 'subject' || name === 'lang') {
      this.#ask?.destroy()
      this.#ask = null
    }
    if (this.#ready) this.#render()
  }

  #render(): void {
    const labels = this.labels
    const root = this.#root
    root.replaceChildren()
    const style = document.createElement('style')
    style.textContent = STYLE
    const form = document.createElement('form')
    form.part.add('form')
    const input = document.createElement('input')
    input.type = 'search'
    input.name = 'q'
    input.required = true
    input.autocomplete = 'off'
    input.placeholder = labels.placeholder
    input.id = 'q'
    input.part.add('input')
    const label = document.createElement('label')
    label.htmlFor = 'q'
    label.textContent = labels.question
    label.part.add('label')
    const submit = document.createElement('button')
    submit.type = 'submit'
    submit.textContent = labels.submit
    submit.part.add('button')
    form.append(input, submit)
    const suggestions = document.createElement('div')
    suggestions.className = 'suggestions'
    suggestions.part.add('suggestions')
    for (const text of (this.getAttribute('suggestions') ?? '').split('|').map((value) => value.trim()).filter(Boolean)) {
      const button = document.createElement('button')
      button.type = 'button'
      button.textContent = text
      button.part.add('suggestion')
      button.addEventListener('click', () => {
        input.value = text
        void this.ask(text)
      })
      suggestions.append(button)
    }
    const answer = document.createElement('div')
    answer.className = 'answer'
    answer.part.add('answer')
    answer.setAttribute('aria-live', 'polite')
    // Children of the element are what the answer area shows before the first question.
    if (this.children.length) answer.append(document.createElement('slot'))
    form.addEventListener('submit', (event) => {
      event.preventDefault()
      const question = input.value.trim()
      if (question) void this.ask(question)
    })
    root.append(style, label, form, suggestions, answer)
  }

  /** Asks a question and shows the answer. Also dispatches `fellow-ask-answer` with the result. */
  async ask(question: string): Promise<AskResult> {
    const labels = this.labels
    const input = this.#root.querySelector<HTMLInputElement>('input')
    if (input) input.value = question
    const answer = this.#root.querySelector('.answer')!
    const line = (text: string, className?: string, part?: string) => {
      const p = document.createElement('p')
      p.textContent = text // never HTML: the text comes from a model or from a file
      if (className) p.className = className
      if (part) p.part.add(part)
      return p
    }
    const status = (text: string) => answer.replaceChildren(line(text, 'status', 'status'))
    const sourceLink = (hit: Hit): HTMLElement | Text => {
      if (!isSafeUrl(hit.url)) return document.createTextNode(hit.title)
      const a = document.createElement('a')
      a.href = hit.url
      a.textContent = hit.title
      a.part.add('source-link')
      a.addEventListener('click', (event) => {
        const nav = new CustomEvent<AskNavigateDetail>('fellow-ask-navigate', {
          detail: { url: hit.url!, title: hit.title },
          bubbles: true,
          composed: true,
          cancelable: true,
        })
        if (!this.dispatchEvent(nav)) event.preventDefault()
      })
      return a
    }
    const sourceHeading = (hit: Hit) => {
      const p = document.createElement('p')
      p.className = 'source'
      p.part.add('source')
      p.append(sourceLink(hit))
      return p
    }
    const modelSources = (hits: Hit[]) => {
      const p = document.createElement('p')
      p.className = 'meta'
      p.part.add('meta')
      const [before = '', after = ''] = labels.answered.split('{sections}')
      if (before) p.append(document.createTextNode(before))
      hits.forEach((hit, index) => {
        if (index > 0) p.append(document.createTextNode(', '))
        p.append(sourceLink(hit))
      })
      if (after) p.append(document.createTextNode(after))
      return p
    }
    const passages = (hits: Hit[], why: string) =>
      answer.replaceChildren(
        line(why, 'meta', 'meta'),
        ...hits.flatMap((hit) => [sourceHeading(hit), line(hit.body.length > 520 ? `${hit.body.slice(0, 520).replace(/\s+\S*$/, '')} …` : hit.body, 'passage', 'passage')]),
      )
    this.dispatchEvent(new CustomEvent('fellow-ask-question', { detail: { question }, bubbles: true, composed: true }))
    status(labels.searching)
    let output: HTMLParagraphElement | null = null
    const result = await this.engine.ask(question, (state) => {
      if (state.state === 'loading-model') status(labels.loadingModel)
      else if (state.state === 'downloading-model') status(labels.downloadingModel.replace('{percent}', String(Math.round(state.progress * 100))))
      else if (state.state === 'answering') {
        if (!output) answer.replaceChildren((output = line('', 'text', 'text')))
        output.textContent = state.text
      }
    })
    if (result.mode === 'model') answer.replaceChildren(line(result.text, 'text', 'text'), modelSources(result.hits))
    else if (result.mode === 'passages') passages(result.hits, result.reason === 'model-failed' ? labels.modelFailed : labels.noModel)
    else status(result.mode === 'none' ? labels.nothing : labels.unavailable)
    this.dispatchEvent(new CustomEvent<AskAnswerDetail>('fellow-ask-answer', { detail: { ...result, question }, bubbles: true, composed: true }))
    return result
  }
}

if (typeof customElements !== 'undefined' && !customElements.get('fellow-ask')) customElements.define('fellow-ask', FellowAskElement)

declare global {
  interface HTMLElementTagNameMap {
    'fellow-ask': FellowAskElement
  }
}
