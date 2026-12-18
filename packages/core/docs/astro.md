# Astro

`@fellowframework/astro` connects an [Astro](https://astro.build) site to Fellow: the framework documentation
becomes a content collection, the standard agent routes are generated from it, and Fellow routes can be served
from Astro endpoints. Astro renders the pages; Fellow keeps the contracts.

```bash
bunx @fellowframework/cli new portal --template astro # new Astro site with Fellow wired up
cd portal && bun install && bun run dev

# Or add Fellow to an existing Astro site:
bun add @fellowframework/astro @fellowframework/core
```

Run Astro on Bun (`bunx --bun astro dev`, `bunx --bun astro build`): the Fellow packages ship TypeScript and do
not run on Node.js.

**The reference example is https://fellow.run itself** (source: https://github.com/FellowFramework/fellow.run):
an Astro site whose `/docs` pages, manifest facts and agent routes come from the installed `@fellowframework/core`,
deployed as static files on Cloudflare Workers.

## The integration

```ts
// astro.config.ts
import fellowAstro from '@fellowframework/astro'
import { defineConfig } from 'astro/config'

export default defineConfig({
  site: 'https://example.com',
  integrations: [
    fellowAstro({
      llms: 'content/llms.md',
      llmsFull: 'content/llms-full.md',
      indexMarkdown: 'content/index.md',
    }),
  ],
})
```

It adds the virtual module `virtual:fellow`, which exports:

- `version`: the version of the installed `@fellowframework/core`;
- `manifest`: the `FrameworkManifest` shipped inside `@fellowframework/core` (packages, requirements, exit codes,
  templates, quickstart commands, `fellow mcp` tools, validator rule count, approval actions and what is not built
  yet — the same data exported from `@fellowframework/core/manifest`);
- `fill(template, extra?)`: replaces `{{version}}`, `{{mcpToolCount}}`, `{{exitCodes}}`, `{{packages}}`,
  `{{requirements}}`, `{{notYet}}`, `{{quickstart}}`, `{{validatorRuleCount}}` and other manifest placeholders.

For its types, add `/// <reference types="@fellowframework/astro/virtual" />` to `src/env.d.ts`.

## Agent routes and Markdown headers

By default, `fellow()` generates the routes an agent-first documentation site needs ([ADR 0021](adr/0021-framework-manifest-and-astro-agent-routes.md)):

| Route | Content |
|---|---|
| `/llms.txt` | Index of every documentation page as Markdown; reads the `llms` template (or a built-in default) and replaces `{{docs}}` and manifest placeholders |
| `/llms-full.txt` | Optional `llmsFull` preamble plus every documentation page, with document titles carried into `## ` headings for search |
| `/docs/[...slug].md` | Plain Markdown copy of every documentation page (under `base`) |
| `/docs.json` | Machine-readable JSON index: installed `version`, `manifest` and every page (`id`, `title`, `description`, `group`) |
| `/sitemap.xml` | XML sitemap of HTML pages (`/`, `base`, every `<base>/<slug>`, plus `sitemap.include` minus `sitemap.exclude`) |
| `/index.md` | Home page as Markdown, generated when `indexMarkdown` is passed |

It also registers an Astro middleware that appends HTTP `Link` headers pointing HTML pages at `/llms.txt` and their
`.md` copy (`rel="alternate"; type="text/markdown"`), and pointing `.md` copies back to their HTML page as
`rel="canonical"`.

- Any file already present in `src/pages/` (for example `src/pages/sitemap.xml.ts`) is left untouched rather than
  shadowed. Pass `routes: false` or `routes: { sitemap: false }` to turn routes off explicitly.
- For static hosts that read `_headers` (Cloudflare Pages, Netlify), pass `headers: true` to emit static rules in
  the build output. For a Cloudflare Worker serving static assets, import `applyAgentHeaders` or `agentLinkHeaders`
  from `@fellowframework/astro/headers` (zero Node or Bun imports).

```ts
// Cloudflare Worker serving dist/
import { applyAgentHeaders } from '@fellowframework/astro/headers'

const response = applyAgentHeaders(asset, url.pathname, {
  site: 'https://example.com',
  indexMarkdown: true,
  noindexPrefixes: ['/blog'], // emits X-Robots-Tag: noindex, nofollow on /blog and /blog/*
})
```

## The documentation as a content collection

```ts
// src/content.config.ts
import { fellowDocs } from '@fellowframework/astro'
import { defineCollection } from 'astro:content'

export const collections = { docs: defineCollection({ loader: fellowDocs() }) }
```

Each entry is one document of the installed version:

| Field | Content |
|---|---|
| `id` | The topic: `routes`, `adr/0017-bun-nitro-without-vite` |
| `data.title`, `data.description` | From the document's heading and first paragraph |
| `data.group`, `data.order` | Navigation group (`Start`, `Build`, ..., `Decisions`) and reading order |
| `body` | The Markdown, with links between documents and `fellow docs <topic>` mentions pointing at site pages |
| rendered HTML | Through Astro's Markdown pipeline: `render(entry)` gives `Content` and `headings` |

`fellowDocs({ base, repository, root })`: `base` is the URL prefix of the pages (default `/docs`), `repository`
is where links to files outside `docs/` point, `root` is where `node_modules` is looked up (default: the Astro
project). Upgrading `@fellowframework/core` is what updates the pages and the manifest; a new document appears
without any change in the site. `@fellowframework/astro/docs` exports the same helpers without Astro
(`docsTopics`, `docsNavigation`, `readTopic`, `linkTopic`, `frameworkVersion`, `frameworkManifest`, `fillTemplate`)
for scripts.

Verify built site pages against the installed CLI with `fellow docs:check dist/index.html dist/llms-full.txt`: it
checks commands, options, `FW-*` diagnostic ids and `@fellowframework/*` imports in Markdown, text and HTML.

## Fellow routes as Astro endpoints

```ts
// src/pages/api/documents.ts
import { fellowEndpoint } from '@fellowframework/astro'
import listDocuments from '~/modules/records/routes/documents.list'

export const prerender = false
export const GET = fellowEndpoint(listDocuments)
```

The route runs through the whole Fellow pipeline: identity, permission, tenant, input and output validation
(see `fellow docs routes`). Path parameters come from Astro's `params`; the file name decides the URL, so keep it
equal to the contract's `path`.

## Ask and search on the site

`<fellow-ask>` from `@fellowframework/ask` works in an Astro page: import `@fellowframework/ask/element` from a
`<script>` and point `source` at a Markdown file of the site (fellow.run uses its `/llms-full.txt`). Use
`capabilities()` to inspect WebMCP and the browser's built-in AI APIs without touching browser globals directly.
See `fellow docs knowledge`.

Tools for agents work the same way: write them once with `defineTool`, register them on a page with
`registerTools` (WebMCP), and serve them at `/mcp` with `createMcpEndpoint` from `@fellowframework/ask/mcp`. The
endpoint is a `fetch` handler, so it also runs in the Cloudflare Worker that serves a static Astro site; fellow.run
does exactly that.

## Limits

- **Endpoints need Bun.** `fellowEndpoint` runs `@fellowframework/core`, which uses Bun APIs: it works when the
  Astro server runs on Bun, not on Node.js adapters and not inside Cloudflare Workers. A static Astro site
  (the documentation collection, generated agent routes, prerendered pages) can be hosted anywhere.
- **No Astro pages from `definePage`.** Pages declared with `definePage` render Vue 3 (`.vue`) or React 19 (`.tsx`)
  components over Inertia v3 (`fellow docs vue`, `fellow docs react`); in an Astro site, write `.astro` pages and call
  routes.
- **Islands and typed clients.** `src/fellow.gen.ts` emits framework-neutral `routes` / `Routes` (and `api` / `pages`
  when `@fellowframework/vue` or `@fellowframework/react` is installed); from an Astro island, call endpoints with
  `fetch` and share Zod schemas through `@fellowframework/core/contracts`.
- **`.astro` files are type checked.** New sites declare `@astrojs/ts-content-mapper` under `contentMappers` in
  `tsconfig.json`, so `fellow check` (TypeScript 7.1, `tsc --noEmit --runExternalCode`) covers the frontmatter and the
  expressions of pages and components; `fellow_types` does too. The mapper declares `node` as its runtime: Fellow runs
  it with Bun, so a machine without Node.js works. On a site that never ran `astro sync`, `fellow check` runs it first,
  because the types of content collections do not exist before. Tested on Astro 7.
- **Same origin.** Fellow ships no CORS middleware: serve the islands and the endpoints from one origin.
- **Server limits.** `server.idleTimeout` in `app.ts` and the clean shutdown (`fellow docs deployment`) belong to Fellow's
  Nitro server too: in an Astro site, the server that runs Astro sets its own.
- **Not-found page.** `errorPage` in `app.ts` applies to Fellow's Nitro server only. In an Astro site, write
  `src/pages/404.astro` as usual.
- **Stored files.** `storage.temporaryUrl` returns a presigned bucket URL on S3, which works anywhere. On the local
  disk it returns a Fellow URL (`/__fellow/files/...`) that only Fellow's Nitro server serves: an Astro site does not
  mount it (Astro does not route `src/pages/` entries starting with `_`). Use S3 storage for files an Astro site
  shows.
