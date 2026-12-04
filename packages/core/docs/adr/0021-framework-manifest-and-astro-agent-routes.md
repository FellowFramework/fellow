# ADR 0021 — Framework manifest and generated Astro agent routes

**Status:** accepted. **Date:** 2026-12-04.

## Context
The documentation of https://fellow.run comes from `docs/` inside the installed `@fellowframework/core`, so it
updates with the package. Two pieces still had to be maintained by hand in every Astro site built with Fellow:

1. **Release facts.** Exit codes, packages, requirements, templates, quickstart commands, `fellow mcp` tool names,
   validator rule count and the "not built yet" list were repeated across the site's HTML, Markdown and agent tool
   definitions, and drifted (for example, the home page showed 12 MCP tools after `fellow mcp` grew to 16).
2. **Agent routes.** Six endpoints (`llms.txt`, `llms-full.txt`, `/docs/[...slug].md`, `docs.json`, `sitemap.xml`,
   `index.md`) plus HTTP `Link` headers pointing HTML pages at their Markdown copies were hand-written boilerplate
   that any documentation site on Fellow would copy verbatim.

## Decision
- **Framework manifest in `@fellowframework/core`.** Ship `manifest.json` alongside `docs/` and export
  `FELLOW_MANIFEST`, `quickstartCommands` and `explainExitCode` from `@fellowframework/core/manifest` (pure data,
  no server imports). Unit tests in `core` and `cli` assert the manifest matches the real package list, `engines.bun`,
  pinned Nitro version, CLI exit codes, templates, approval actions, `fellow mcp` tool list and Architecture
  Validator rule count, so it cannot drift silently.
- **`virtual:fellow` carries `manifest` and `fill`.** `@fellowframework/astro` reads `manifest.json` from the
  installed `@fellowframework/core` and exports `version`, `manifest` and `fill(template, extra?)` from
  `virtual:fellow`, so pages and templates use placeholders such as `{{mcpToolCount}}`, `{{exitCodes}}` and
  `{{notYet}}`.
- **Generated agent routes in `fellow()`.** The Astro integration injects `/llms.txt`, `/llms-full.txt`,
  `<base>/[...slug].md`, `/docs.json`, `/sitemap.xml` and (when `indexMarkdown` is set) `/index.md`, expanding
  manifest placeholders in caller-supplied templates or using built-in defaults. Existing files in `src/pages/` are
  never shadowed, and `routes: false` (or per-route flags) turns them off.
- **Markdown `Link` headers everywhere.** The integration registers an Astro middleware for dev and SSR, offers
  `headers: true` for static `_headers` hosts, and exports `@fellowframework/astro/headers` (`agentLinkHeaders`,
  `applyAgentHeaders`) with zero Node or Bun imports for edge runtimes such as Cloudflare Workers.
- **`fellow docs:check [paths...]`.** Accepts explicit Markdown, plain text and HTML paths so sites can verify
  their built pages against the installed CLI during the build.

## Consequences
- Every fact about a Fellow release has one source of truth inside `@fellowframework/core` and is checked by CI.
- An Astro documentation site built on `@fellowframework/astro` needs only its own pages and content templates;
  agent routes, `/docs.json` (which now carries `manifest`) and `Link` headers come from the integration.
- The `manifest.json` data is bundled as plain JSON: `@fellowframework/core/manifest`, `@fellowframework/astro/template`
  and `@fellowframework/astro/headers` stay free of Node and Bun imports so Workers and browsers can use them.
