# @fellowframework/react

React 19 integration of [Fellow Framework](https://fellow.run): pages over the Inertia v3 protocol (`@inertiajs/react`),
a client typed from the server contracts, `useForm` with the server's schemas, `useQuery`, `usePagination`, `useAuth`
and `useChannel`.

```bash
bunx @fellowframework/cli new my-app --template react
cd my-app && bun install
bun fellow types && bun fellow doctor
bun fellow check --tests && bun fellow dev
```

```tsx
// src/main.tsx
import { createFellowApp } from '@fellowframework/react'
import { pages } from './fellow.gen'

createFellowApp({ pages, title: (title) => (title ? `${title} · My app` : 'My app') })
```

A screen is a page contract (`definePage`, with access, tenant and a props schema) plus a `.tsx` component that
receives the validated props. `fellow make:page` writes both, with a test.

## FAQ

### Is it Next.js?
No. `.tsx` pages and dependencies are compiled with `Bun.build` and served by Nitro 3 in one Bun process, without
Next.js, Vite or Node.js. Navigation follows the Inertia v3 protocol.

### Does `useForm` validate with the server's rules?
Yes: pass the route's body schema as `schema` (Zod by default, or any Standard Schema) and the form checks it in
the browser before sending; the server checks it again, with the same rules.

### Is there server-side rendering?
Not of React components with hydration yet. Content that must be readable without JavaScript can declare a
server-rendered `document` and be exported as static files.

### Which other front ends are there?
Vue 3 through `@fellowframework/vue` (also over Inertia v3), and Astro sites through `@fellowframework/astro`. See
https://fellow.run/docs/react, https://fellow.run/docs/vue and https://fellow.run/docs/astro.

## Version and source

Pre-release (`1.0.0-alpha.N`): APIs may change before 1.0.0. All `@fellowframework/*` packages share one version,
listed in the [CHANGELOG](https://github.com/FellowFramework/fellow/blob/main/CHANGELOG.md). Source:
[packages/react](https://github.com/FellowFramework/fellow/tree/main/packages/react). Issues:
https://github.com/FellowFramework/fellow/issues. MIT.
