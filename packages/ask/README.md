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

Pre-release: APIs may change before 1.0.0. MIT.
