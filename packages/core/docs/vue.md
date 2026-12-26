# Vue

Vue 3 is one of Fellow's first-class front ends (alongside React 19 and Astro). `@fellowframework/vue` renders pages
over the [Inertia](https://inertiajs.com) v3 protocol and gives components a client typed from the server contracts.
`@fellowframework/build` compiles single-file components with `Bun.build`: no Vite, no Node.js, no Nuxt.

```bash
bunx @fellowframework/cli new my-app --frontend vue   # vue is the default; add --template saas for multi-tenant auth
cd my-app && bun install && cp .env.example .env
bun fellow migrate && bun fellow dev
```

## How a screen is made

| Piece | File | Role |
|---|---|---|
| Page contract | `modules/<module>/routes/<name>.page.ts` | `definePage`: path, access, tenant, props schema, handler |
| Component | `modules/<module>/pages/<Name>.vue` | Receives the validated props |
| Entry | `src/main.ts` | `createFellowApp({ pages })` boots Vue over Inertia |
| Generated | `src/fellow.gen.ts` | `pages` (one lazy import per component) and `api` (typed client) |

`fellow make:page <module>/<Path>` (for example `records/documents/Show`) writes the contract, the component and a test. `fellow dev` regenerates
`src/fellow.gen.ts` when a contract changes and keeps component state across edits (HMR).

`fellow make:resource ... --page` adds an index page with a create form, one control per field: lists (`strings`,
`uuids`) are a text input split on commas, `json` a textarea that keeps the text until it parses (the schema then
reports invalid JSON on the field). These controls are a starting point, not a list editor or a JSON editor.

```ts
// src/main.ts
import { createFellowApp } from '@fellowframework/vue'
import { pages } from './fellow.gen'

void createFellowApp({ pages, title: (title) => `${title} · My app` })
```

`createFellowApp` also takes `layout` (default layout for every page), `plugins` (Vue plugins) and `progress`
(`false` or `{ color }`).

## What `@fellowframework/vue` exports

| Export | Use |
|---|---|
| `createFellowApp` | Boot the application. Errors and unknown URLs render the built-in `fellow/Error`, or the page named by `errorPage` in `app.ts` (`fellow docs pages`) |
| `useAuth()` | `auth`, `isAuthenticated`, `can(permission)` for presentation; the server authorizes again |
| `useForm(api, routeId, initial, { schema, onSuccess })` | Form bound to a route: validates with the server's Zod schema, maps 422 issues to fields, and exposes `errorCode` from the last `ApiError` |
| `useQuery(api, routeId, args)` | Loads a GET route and reloads when the arguments change: `data`, `error`, `loading`, `refresh()` |
| `usePagination(api, routeId, { limit })` | Offset pagination over a list route that takes `limit`/`offset` and returns `{ items }` |
| `createClient`, `ApiError` | The typed client behind `api` (`api.call(routeId, { params, query, body })` for imperative requests); `ApiError` has `code`, `status`, `requestId`, `fieldErrors` |
| `subscribeChannel` | Server-Sent Events channels (see `fellow docs operations`) |
| `Head`, `Link`, `router`, `usePage`, `Deferred`, `WhenVisible`, `useHttp`, `usePoll`, `usePrefetch`, `useRemember`, `setLayoutProps`, `resetLayoutProps` | Re-exported from `@inertiajs/vue3` v3 |

```vue
<script setup lang="ts">
import { useForm, usePagination, useAuth, Head } from '@fellowframework/vue'
import { api } from '~/src/fellow.gen'
import { documentSchema } from '~/modules/records/entities/document'

const { can } = useAuth()
const list = usePagination(api, 'records.documents.list', { limit: 20 })
const form = useForm(api, 'records.documents.create', { title: '' }, { schema: documentSchema.pick({ title: true }), onSuccess: () => list.refresh() })
</script>
```

## Showing stored files

A page shows an uploaded file (a logo, a scanned document) through a URL its props carry: the page handler returns
`storage.temporaryUrl(path)` and the component uses it as is, `<img :src="logoUrl">` or
`<a :href="minutesUrl">`. Nothing Vue-specific is involved; the URL is signed for the local disk and presigned on
S3 (`fellow docs services`).

## Help inside the application

`<fellow-ask>` answers questions from the application's own `docs/` and contracts, on the user's device. Import
`@fellowframework/ask/element` in the page and use the tag; the build leaves `fellow-*` tags to the browser. See
`fellow docs knowledge`.

## Rules the validator enforces

- Components import schemas from `@fellowframework/core/contracts` (browser-safe) or from entity files, never
  server code (FW-ARCH-004).
- `src/fellow.gen.ts` matches the contracts (FW-GEN-003): run `fellow types`, or let `dev`/`build` do it. `fellow dev`
  regenerates it when a route file or a page component is added or removed.

## Type checking

`fellow check` runs the application's TypeScript 7.1 over every `.ts` file: routes, services, composables and the
generated client, so a page that calls a route with the wrong body fails where the call is written in TypeScript.

What it does not check yet: the `<script setup>` block and the template **inside `.vue` files**. `fellow check` says so
after its result, with the number of files (`data.notTypeChecked.vue` in `--json`). TypeScript 7.1 can read
them through a content mapper, and `@vue/content-mapper` exists, but it is an alpha (4.0.0-alpha.13 on 2026-12-17) and
runs only on Node.js: under Bun 1.5.0 every `.vue` file still fails with `Failed to generate the virtual code` (the error
TypeScript's synchronous API gives under Bun). Fellow runs content
mappers with Bun and never with Node, so the Vue template does not declare it. Tried with Node, it does find errors in
both the script and the template; when it runs on Bun, declaring it under `contentMappers` in `tsconfig.json` is all
`fellow check` needs. Until then, keep logic in `.ts` files, where it is checked. React pages (`.tsx`) are checked in
full today.

## Rendering and SSR with hydration

By default Vue pages render in the browser. To enable **server-side rendering with Vue 3 `createSSRApp` hydration** on
first visits, set `ssr: true` in `app.ts` (or export `createFellowSsr({ pages, layout, plugins, title })` from `src/ssr.ts`
using `@fellowframework/vue/ssr`). For lightweight static HTML without hydration or `--preset static` exports, declare
`document` on `definePage`: see `fellow docs pages` and `fellow docs adr/0018-document-and-static-export`.

## Streaming AI responses

Consume SSE streams from `agent.stream()` + `toSseResponse()` with the `useAiStream(url, options)` composable from
`@fellowframework/vue/ai`. It uses POST `fetch()` + `ReadableStream` with automatic `x-csrf-token` headers and
`stop()` abort handling (`fellow docs ai`).

Read next: `fellow docs pages`, `fellow docs routes`, `fellow docs auth`, `fellow docs ai`.
