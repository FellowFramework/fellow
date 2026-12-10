# @fellowframework/astro

> **Save the date — Fellow Framework 1.0.0 Stable launches on March 13, 2027!**
> The countdown is officially on. Jump into the pre-release today, build alongside your AI agents, and help shape the final 1.0.0 contracts — see the [Roadmap](https://github.com/FellowFramework/fellow/blob/main/ROADMAP.md).

Astro integration of [Fellow Framework](https://fellow.run): the framework documentation as a content
collection (`fellowDocs`), generated agent routes (`/llms.txt`, `/llms-full.txt`, `.md` copies, `/docs.json`,
`/sitemap.xml` and Markdown `Link` headers), the release manifest in `virtual:fellow`, and Fellow routes as Astro
endpoints (`fellowEndpoint`). Astro renders the pages; Fellow keeps the contracts.

```bash
bunx @fellowframework/cli new portal --template astro  # new Astro site with Fellow wired up
cd portal && bun install && bun run dev

# Or add Fellow to an existing Astro site:
bun add @fellowframework/astro @fellowframework/core
```

```ts
// astro.config.ts
import fellowAstro from '@fellowframework/astro'
import { defineConfig } from 'astro/config'

export default defineConfig({ integrations: [fellowAstro()] })
```

The reference example is https://fellow.run itself (source:
https://github.com/FellowFramework/fellow.run): its `/docs` pages come from the `docs/` directory of the installed
`@fellowframework/core`.

## FAQ

### Does it run on Node.js?
Run Astro on Bun (`bunx --bun astro dev`, `bunx --bun astro build`). Endpoints need the Astro server on Bun; a
static site built with the documentation collection can be hosted anywhere.

### Can `definePage` render Astro pages?
No. `definePage` renders Vue 3 (`.vue`) and React 19 (`.tsx`) components over Inertia v3 (`fellow docs vue`,
`fellow docs react`). In an Astro site, write `.astro` pages and call Fellow routes; islands use `fetch` and share Zod
schemas from `@fellowframework/core/contracts`.

### Does it work with Astro 7 and TypeScript 7.1 content mappers?
Yes. `@fellowframework/astro` is tested on Astro 7 (`>=5.0.0`) under Bun, and `fellow check` automatically detects
`contentMappers` (such as `@astrojs/ts-content-mapper`) in `tsconfig.json` and runs `tsc --noEmit --runExternalCode`.

### Can I add questions answered from the docs?
Yes: `<fellow-ask>` from `@fellowframework/ask` is a custom element; fellow.run uses it on its home page.

Guide: https://fellow.run/docs/astro

## Version and source

**Fellow Framework 1.0.0 Stable launches on March 13, 2027!** Currently in pre-release (`1.0.0-alpha.N`) on the road
through beta and release candidates — APIs may still evolve before 1.0.0. All `@fellowframework/*` packages share one
version, tracked in the [Roadmap](https://github.com/FellowFramework/fellow/blob/main/ROADMAP.md) and
[CHANGELOG](https://github.com/FellowFramework/fellow/blob/main/CHANGELOG.md). Source:
[packages/astro](https://github.com/FellowFramework/fellow/tree/main/packages/astro). Issues:
https://github.com/FellowFramework/fellow/issues. MIT.
