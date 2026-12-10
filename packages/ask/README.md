# @fellowframework/ask

> **Save the date — Fellow Framework 1.0.0 Stable launches on March 13, 2027!**
> The countdown is officially on. Jump into the pre-release today, build alongside your AI agents, and help shape the final 1.0.0 contracts — see the [Roadmap](https://github.com/FellowFramework/fellow/blob/main/ROADMAP.md).

`<fellow-ask>`: a question box answered on the user's device, from a Markdown text. Part of
[Fellow Framework](https://fellow.run), usable anywhere: it is a custom element with no dependencies.
The same package turns tools for agents into WebMCP tools on a page and into an MCP endpoint on a server.

```html
<script type="module">import '@fellowframework/ask/element'</script>
<fellow-ask source="/llms-full.txt" subject="my product"></fellow-ask>
```

- Finds the sections (`## ` headings) that match the question, in the browser, with typo tolerance and built-in Unicode tokenization & UI labels in **11 languages** (`en`, `zh`, `de`, `ja`, `hi`, `fr`, `ru`, `it`, `pt`, `ko`, `es` across Latin, CJK, Hangul, Cyrillic and Devanagari scripts).
- Answers with the browser's built-in model where there is one; shows the sections where there is none.
- Offers the same search to browser agents through WebMCP.
- `capabilities()` checks WebMCP and the browser's built-in AI APIs (`LanguageModel`, `Translator`, `Summarizer`, `LanguageDetector`).
- `createPageTranslator()` translates the page with the on-device Translator API.

In a Fellow application the text comes from the application itself, its `docs/` folder and its contracts, at
`/__fellow/knowledge.txt`. Guide: https://fellow.run/docs/knowledge

## FAQ

### Does it need Fellow Framework?
No. Point `source` at any Markdown text with `## ` sections (an `llms-full.txt`, a handbook, a changelog) and it
works on any page, in Vue, Astro, React or plain HTML. In a Fellow application the text is generated from the
application's `docs/` and contracts.

### Which browsers answer with a model?
Recent desktop Chrome has the built-in model. Elsewhere the element shows the matching sections instead of a
written answer. The question is not sent to a server: search and answer run on the user's device.

### What does an agent see?
Where the browser ships WebMCP (still a proposal), the same search is registered as a tool, `search_knowledge` by
default. Elsewhere it is ignored.

### Can my site offer its own tools to agents?
Yes. Write each tool once with `defineTool` (a JSON Schema for the arguments and a `run` function), register them on
a page with `registerTools`, and serve the same list at `/mcp` with `createMcpEndpoint` from
`@fellowframework/ask/mcp`, a `fetch` handler for Cloudflare Workers, Bun or Deno built on the official MCP SDK.
https://fellow.run/mcp is built this way. Guide: https://fellow.run/docs/knowledge

### Which languages are built in?
Eleven languages covering the world's largest economies (`en`, `zh`, `de`, `ja`, `hi`, `fr`, `ru`, `it`, `pt`, `ko`, `es`): native UI labels (`LABELS`) and Unicode script-aware tokenization for Latin (with German `ß`), CJK (Han, Hiragana, Katakana with `ー`), Hangul, Cyrillic and Devanagari. Pass `lang` on `<fellow-ask>` or customize any text via `element.labels`.

### Does the MCP endpoint add weight to the element?
No. Only `@fellowframework/ask/mcp` uses `@modelcontextprotocol/server`; the element and the root entry import
nothing.

## Version and source

**Fellow Framework 1.0.0 Stable launches on March 13, 2027!** Currently in pre-release (`1.0.0-alpha.N`) on the road
through beta and release candidates — APIs may still evolve before 1.0.0. All `@fellowframework/*` packages share one
version, tracked in the [Roadmap](https://github.com/FellowFramework/fellow/blob/main/ROADMAP.md) and
[CHANGELOG](https://github.com/FellowFramework/fellow/blob/main/CHANGELOG.md). Source:
[packages/ask](https://github.com/FellowFramework/fellow/tree/main/packages/ask). Issues:
https://github.com/FellowFramework/fellow/issues. MIT.
