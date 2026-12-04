# @fellowframework/ask

`<fellow-ask>`: a question box answered on the user's device, from a Markdown text. Part of
[Fellow Framework](https://fellow.run), usable anywhere: it is a custom element with no dependencies.

```html
<script type="module">import '@fellowframework/ask/element'</script>
<fellow-ask source="/llms-full.txt" subject="my product"></fellow-ask>
```

- Finds the sections (`## ` headings) that match the question, in the browser.
- Answers with the browser's built-in model where there is one; shows the sections where there is none.
- Offers the same search to browser agents through WebMCP.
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

## Version and source

Pre-release (`1.0.0-alpha.N`): APIs may change before 1.0.0. All `@fellowframework/*` packages share one version,
listed in the [CHANGELOG](https://github.com/FellowFramework/fellow/blob/main/CHANGELOG.md). Source:
[packages/ask](https://github.com/FellowFramework/fellow/tree/main/packages/ask). Issues:
https://github.com/FellowFramework/fellow/issues. MIT.
