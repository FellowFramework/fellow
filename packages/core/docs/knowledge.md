# Knowledge and Ask

A Fellow application can say what it knows about itself: the Markdown files of its `docs/` folder and, from the
contracts, every route and page with who may use it. That text has one format and three readers:

- **agents**, through the CLI (`fellow knowledge`), the MCP tool `fellow_knowledge`, and in the browser through
  WebMCP;
- **people**, through `<fellow-ask>`: a question box answered on their own device;
- **anything else** that reads Markdown, at `GET /__fellow/knowledge.txt`.

Nothing is sent to an AI service. The question is answered by the model built into the browser, from sections
found by a search that also runs in the browser. Where there is no built-in model, the person gets the sections
themselves, word for word.

## The two sources

| Source | Comes from | Good for |
|---|---|---|
| `docs` | `docs/**/*.md` at the project root. `README.md` or `index.md` comes first | Help inside the system: how the work is done, in the words of the business |
| `contracts` | `defineRoute`, `definePage` and the module manifests: method and path, who may use it, tenant, inputs, outputs, error codes, permissions and roles | Agents, and questions like "who can approve this?" |

Every `## ` heading starts one section. A document's title is carried into its headings
(`## Review — Deciding`), so a section still says where it comes from when it is read alone. One section is
written per module, per route and per page. Write `docs/` with that in mind: short sections, one subject each.

```bash
fellow knowledge                      # both sources, as Markdown
fellow knowledge --source docs        # only one
fellow knowledge --json               # { title, sources, sections: [{ title, body }] }
```

## Serving it

Off by default. Turn it on in `app.ts`:

```ts
import { defineApp } from '@fellowframework/core'

export default defineApp({
  knowledge: { sources: ['docs', 'contracts'], access: { permission: 'records.document.read' } },
})
```

| Option | Values | Default |
|---|---|---|
| `sources` | `'docs'`, `'contracts'` | both |
| `access` | `'public'`, `'authenticated'`, `{ permission }` | `'authenticated'` |

`GET /__fellow/knowledge.txt` then answers `text/markdown` to whoever `access` allows (session cookie or bearer
token), 401 or 403 to the rest, and 404 while `knowledge` is not set. The text is generated when the server is
built, so a change in `docs/` reaches production with the next build (and the dev server with a restart).

**`contracts` lists every route of the application**, with its permission. That is not secret (the pipeline
enforces access whatever a reader knows), but it is a map: keep `access` at `'authenticated'` or a permission
unless the application is public. For public help, serve only `docs`: `{ sources: ['docs'], access: 'public' }`.

## `<fellow-ask>`

`@fellowframework/ask` is a browser package: the element and the root entry have no dependencies (only its
`/mcp` entry, for servers, uses the MCP SDK). It ships compiled JavaScript, so it works in any front end and bundler,
or straight from a `<script type="module">`.

```bash
bun add @fellowframework/ask
```

```html
<script type="module">import '@fellowframework/ask/element'</script>
<fellow-ask subject="the records application" suggestions="Who can approve a document?|How do I send one for review?"></fellow-ask>
```

| Attribute | Meaning | Default |
|---|---|---|
| `source` | URL of the Markdown text | `/__fellow/knowledge.txt` |
| `subject` | What the text is about, told to the model | "this application" |
| `lang` | Language of the text and of the element's own words (11 built in: `en`, `zh`, `de`, `ja`, `hi`, `fr`, `ru`, `it`, `pt`, `ko`, `es`, with Unicode script tokenization across Latin, CJK, Hangul, Cyrillic and Devanagari) | `<html lang>` |
| `suggestions` | Questions offered as buttons, separated by `\|` | none |
| `placeholder`, `button` | Text of the field and of the button | from `lang` |
| `limit` | Sections used per answer | 3 |
| `tools` | `off` keeps the search from being offered to browser agents | on |
| `tool-name` | Name of the WebMCP tool | `search_knowledge` |

Children of the element are shown in the answer area until the first question.

Properties, set from JavaScript: `labels` (any text of the element) and `options` (search synonyms and stop
words, the instruction given to the model, and `fetch` for a source that needs a bearer token; by default the
request carries the session cookie). Events: `fellow-ask-question`, `fellow-ask-answer` (`detail.mode` is
`model`, `passages`, `none` or `unavailable`, with the sections used) and `fellow-ask-tool` (an agent used the
search). Style it with `::part(input)`, `::part(button)`, `::part(answer)`, `::part(suggestion)` and the custom
properties `--fellow-ask-accent`, `--fellow-ask-accent-text`, `--fellow-ask-border`, `--fellow-ask-field`,
`--fellow-ask-radius`.

In a Fellow page (Vue), import the element once and use the tag; the Fellow build leaves `fellow-*` tags to the
browser:

```vue
<script setup lang="ts">
import '@fellowframework/ask/element'
</script>

<template>
  <fellow-ask subject="the records application" />
</template>
```

In Astro, import it from a `<script>` in the page; in React, import it in a client component and write the tag.
https://fellow.run uses it on its home page, with `source="/llms-full.txt"`.

## Without the element

```ts
import { capabilities, createAsk, createIndex, createPageTranslator, registerSearchTool } from '@fellowframework/ask'

const ask = createAsk({ source: '/__fellow/knowledge.txt', subject: 'the records application', languages: ['pt'] })
const hits = await ask.search('who approves a document?')            // [{ title, body, score }]
const result = await ask.ask('who approves a document?', (status) => {}) // { mode, text, hits }
await registerSearchTool(ask)                                        // WebMCP, where the browser has it

const caps = await capabilities()                                    // { webmcp, prompt, translator, summarizer, detector }

const translator = createPageTranslator()                            // <html lang> → the browser's language
if (await translator.available()) await translator.translate()       // translator.restore() puts the text back

const index = createIndex([{ title: '/docs/tenancy', body: 'Row-level security' }])
index.search('tenency')                                              // typo-tolerant by default (fuzzy: false to disable)
```

`source` may be any Markdown text with `## ` sections, not only the one Fellow generates: an `llms-full.txt`, a
handbook, a changelog. `createIndex` also accepts an array of `{ title, body }` sections directly, and tolerates
typos, transpositions and prefixes by default (exact matches still rank higher; pass `{ fuzzy: false }` for exact
terms only). `capabilities({ from, to, languages, timeoutMs })` checks WebMCP and the browser's built-in AI APIs
(`LanguageModel`, `Translator`, `Summarizer`, `LanguageDetector`) without throwing or hanging on a stalled API.

## Agent tools: WebMCP and an MCP endpoint

A tool for agents is written once, as plain data and a function, and offered two ways
([ADR 0020](adr/0020-agent-tools-webmcp-and-mcp-endpoint.md)):

```ts
// tools.ts: shared by the page and the server
import { defineTool } from '@fellowframework/ask'

export const status = defineTool({
  name: 'shop_status',
  description: 'Returns the version and what is not built yet.',
  inputSchema: { type: 'object', properties: {} },
  annotations: { readOnlyHint: true },
  run: () => ({ version: '1.2.0', notYet: ['refunds by bank transfer'] }), // an object: text and structuredContent
})
```

```ts
// In the page: WebMCP, where the browser has it (returns the names registered, none elsewhere)
import { registerTools } from '@fellowframework/ask'
await registerTools([status], { onUse: (name) => console.info('an agent used', name) })
```

```ts
// On the server (Cloudflare Workers, Bun, Deno): an MCP endpoint over Streamable HTTP
import { createIndex, searchTool } from '@fellowframework/ask'
import { createMcpEndpoint } from '@fellowframework/ask/mcp'
import handbook from './handbook.md' with { type: 'text' } // any Markdown text with ## sections
const mcp = createMcpEndpoint({ name: 'shop-docs', version: '1.2.0', tools: [status, searchTool(createIndex(handbook))] })
export default { fetch: (request: Request) => (new URL(request.url).pathname === '/mcp' ? mcp.fetch(request) : new Response('Not found', { status: 404 })) }
```

- `inputSchema` is JSON Schema; the endpoint validates every call against it and refuses what does not match.
  Throw an `Error` in `run` to report a failure.
- `searchTool(index, { name, source, maxLimit })` searches the `## ` sections of a text: a `SectionIndex` from
  `createIndex(text)`, an `Ask`, or any object with `search(query, limit)`. `<fellow-ask>` registers one for its text.
- The endpoint is stateless and public: it does no authentication or rate limiting (put the platform's limiter in
  front of it) and sends CORS headers for any origin unless `origin` says otherwise.
- https://fellow.run is the reference: one module of tools, registered on its pages and served at
  https://fellow.run/mcp.

## Authenticated comments (`<fellow-comments>`)

`@fellowframework/ask/comments` ships a zero-dependency custom element (`<fellow-comments slug="..." />`) paired with
`createEdgeAuth` and `createCommentsHandler` from `@fellowframework/core/edge` (Google and GitHub OAuth with PKCE,
signed `HttpOnly` sessions, CSRF) and `createPostgresCommentStore` (PostgreSQL 19 via `Bun.SQL`). All user text is
rendered strictly via `textContent` (no raw HTML) so sites stay first-party without third-party comment trackers or
external databases ([ADR 0026](adr/0026-edge-oauth-and-fellow-comments.md)).

## Limits

- **The built-in model exists in recent desktop Chrome.** Elsewhere the element shows the sections found. Both
  are useful; only one is a written answer.
- **It is a small model.** It answers what the sections say and is told to refuse the rest. Vague or missing
  documentation gives vague answers: the fix is in `docs/`.
- **Translation happens in the browser**, so search engines still see the original language.
- **WebMCP is a proposal** that few browsers ship; the tool is registered where it exists and ignored elsewhere.
- **Semantic embeddings are deferred** until zero-install browser/OS primitives (such as Chrome's proposed Embedding API) mature and prove gains in `benchmarks/agent`: see [ADR 0025](adr/0025-zero-install-semantic-search-strategy.md).
