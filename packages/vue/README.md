# @fellowframework/vue

Vue 3 integration of [Fellow Framework](https://fellow.run): pages over the Inertia protocol, a client typed from
the server contracts, `useForm` with the server's schemas, `useQuery`, `usePagination` and `useAuth`.

```bash
bunx @fellowframework/cli new my-app        # web template: one module, one page
cd my-app && bun install && cp .env.example .env
bun fellow migrate && bun fellow dev
```

```ts
// src/main.ts
import { createFellowApp } from '@fellowframework/vue'
import { pages } from './fellow.gen'

createFellowApp({ pages, title: (title) => `${title} · My app` })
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
Not of Vue components with hydration yet. Content that must be readable without JavaScript can declare a
server-rendered `document` and be exported as static files.

### Which other front ends are there?
React 19 through `@fellowframework/react` (also over Inertia v3), and Astro sites through `@fellowframework/astro`. See
https://fellow.run/docs/vue, https://fellow.run/docs/react and https://fellow.run/docs/astro.

## Version and source

Pre-release (`1.0.0-alpha.N`): APIs may change before 1.0.0. All `@fellowframework/*` packages share one version,
listed in the [CHANGELOG](https://github.com/FellowFramework/fellow/blob/main/CHANGELOG.md). Source:
[packages/vue](https://github.com/FellowFramework/fellow/tree/main/packages/vue). Issues:
https://github.com/FellowFramework/fellow/issues. MIT.
