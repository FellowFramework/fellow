# @fellowframework/vue

> **Save the date — Fellow Framework 1.0.0 Stable launches on March 13, 2027!**
> The countdown is officially on. Jump into the pre-release today, build alongside your AI agents, and help shape the final 1.0.0 contracts — see the [Roadmap](https://github.com/FellowFramework/fellow/blob/main/ROADMAP.md).

Vue 3 integration of [Fellow Framework](https://fellow.run): pages over the Inertia v3 protocol (`@inertiajs/vue3`),
opt-in SSR with `createSSRApp` hydration (`@fellowframework/vue/ssr`), a client typed from the server contracts,
`useForm` with the server's schemas, `useQuery`, `usePagination`, `useAuth` and `subscribeChannel`.

```bash
bunx @fellowframework/cli@latest new my-app --frontend vue    # vue is the default; add --template saas for multi-tenant auth
cd my-app && bun install && cp .env.example .env
docker compose up -d --wait                            # PostgreSQL 19 on this computer, or point .env to yours
bun fellow migrate && bun fellow dev
```

```ts
// src/main.ts
import { createFellowApp } from '@fellowframework/vue'
import { pages } from './fellow.gen'

void createFellowApp({ pages, title: (title) => `${title} · My app` })
```

A screen is a page contract (`definePage`, with access, tenant and a props schema) plus a `.vue` component that
receives the validated props. `fellow make:page` writes both, with a test.

## FAQ

### Is it Nuxt?
No. Single-file components are compiled with `Bun.build` and served by Nitro 3, without Nuxt, Vite or Node.js.
Navigation follows the Inertia protocol.

### Does `useForm` validate with the server's rules?
Yes: pass the route's body schema as `schema` (Zod by default, or any Standard Schema) and the form checks it in
the browser before sending; the server checks it again, with the same rules.

### Is there server-side rendering?
Yes. Set `ssr: true` in `app.ts` (or export `createFellowSsr` from `src/ssr.ts` via `@fellowframework/vue/ssr`) to
render first visits on the server in Bun/Nitro 3 and hydrate on the client with `createSSRApp`. Content that needs
static HTML without hydration can still declare `document` and export with `--preset static`.

### Which other front ends are there?
React 19 through `@fellowframework/react` (also over Inertia v3), and Astro sites through `@fellowframework/astro`. See
https://fellow.run/docs/vue, https://fellow.run/docs/react and https://fellow.run/docs/astro.

## Version and source

**Fellow Framework 1.0.0 Stable launches on March 13, 2027!** Currently in beta (`1.0.0-beta.N`) on the road
through beta and release candidates — APIs may still evolve before 1.0.0. All `@fellowframework/*` packages share one
version, tracked in the [Roadmap](https://github.com/FellowFramework/fellow/blob/main/ROADMAP.md) and
[CHANGELOG](https://github.com/FellowFramework/fellow/blob/main/CHANGELOG.md). Source:
[packages/vue](https://github.com/FellowFramework/fellow/tree/main/packages/vue). Issues:
https://github.com/FellowFramework/fellow/issues. MIT.
