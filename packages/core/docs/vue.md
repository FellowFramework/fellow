# Vue

Vue 3 is one of Fellow's first-class front ends (alongside React 19 and Astro). `@fellowframework/vue` renders pages
over the [Inertia](https://inertiajs.com) v3 protocol and gives components a client typed from the server contracts.
`@fellowframework/build` compiles single-file components with `Bun.build`: no Vite, no Node.js, no Nuxt.

```bash
bunx @fellowframework/cli@latest new my-app --frontend vue   # vue is the default; add --template saas for multi-tenant auth
cd my-app && bun install && cp .env.example .env
docker compose up -d --wait                           # PostgreSQL 19 on this computer, or point .env to yours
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
| `localDateTime(value)`, `dateTimeOf(event)` | The two ways of `<input type="datetime-local">`: an instant in the zone of the person, and what the person typed as an instant |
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

With `strictForms: true` in `AppTypes` (`app.ts`, as new applications have it), the fields of `form.data` are those of the route's body and those the
form starts from, so a misspelt one is an error. A number or a date that starts empty starts as `null`: until it is filled it may be `null` or `''`,
which is what a browser gives when a number is cleared, and the schema refuses it on the field. A form that does not follow the body of its route says
its own types: `useForm(api, routeId, initial as never)`. Without `strictForms`, `form.data` takes any name, as it always did.

A field that started as `null` and was cleared is sent as `null`, with either.

## Showing stored files

A page shows an uploaded file (a logo, a scanned document) through a URL its props carry: the page handler returns
`storage.temporaryUrl(path)` and the component uses it as is, `<img :src="logoUrl">` or
`<a :href="minutesUrl">`. Nothing Vue-specific is involved; the URL is signed for the local disk and presigned on
S3 (`fellow docs services`).

## Help inside the application

`<fellow-ask>` answers questions from the application's own `docs/` and contracts, on the user's device. Import
`@fellowframework/ask/element` in the page and use the tag; the build leaves `fellow-*` tags to the browser. See
`fellow docs knowledge`.

## What a component may be written with

- **`<script setup>`, the Options API and `defineComponent()`,** in one file or in several, with TypeScript or without it. `fellow dev`,
  the build and the server draw the same.
- **`defineProps<Props>()` takes a type of another file** (*Preview*)**:** of the application (`~/src/types`, `./types`), of a module, or of a
  package. Vue reads the file to know the props and which of them are booleans, so it has to understand what is written: an
  interface, an object type, `extends`, an intersection, `Pick`, `Omit`, `Partial`. A type that is computed (`z.infer<typeof schema>`, a conditional type) it does not, and says so. Then write the props:
  `defineProps<{ document: Document }>()` works with any type, because the name `document` is there.
- **A type of a package** is found beside its JavaScript (`index.d.ts`) or where its `package.json` says (`types`). `HTMLAttributes` of Vue is a computed type: with `interface Props extends /* @vue-ignore */ HTMLAttributes`, Vue takes only the
  props you wrote, and the rest arrives as attributes.
- A file that Vue cannot compile is FW-PAGE-005 in `fellow check`, with its line, before anybody opens the page.

## Rules the validator enforces

- Components import schemas from `@fellowframework/core/contracts` (browser-safe) or from entity files, never
  server code (FW-ARCH-004).
- `src/fellow.gen.ts` matches the contracts (FW-GEN-003): run `fellow types`, or let `dev`/`build` do it. `fellow dev`
  regenerates it when a route file or a page component is added or removed.

## Type checking

`fellow check` runs the application's TypeScript 7.1 over the `.ts` files and, in new projects, inside the `.vue` files: the
`<script setup>` block and the template. A misspelt field, a route that does not exist, a value of another type and a
component that is not there are errors with their file and line.

TypeScript reads `.vue` files through Vue's own content mapper, `@vue/content-mapper`, and Fellow runs it with Bun: no
Node.js. It is an alpha with a new version almost every day, so `package.json` has the exact version Fellow was tested with,
and `fellow upgrade` raises it. To turn it on in an application made before 1.0.0-beta.9:

1. `bun add -d --exact @vue/content-mapper@4.0.0-alpha.19`;
2. in `tsconfig.json`, `"contentMappers": [{ "package": "@vue/content-mapper", "extensions": [".vue"] }]`;
3. in `src/env.d.ts`, take out `declare module '*.vue'`: with it, a component that does not exist is not an error.

Without the mapper `fellow check` says after its result how many files it left out (`data.notTypeChecked.vue` in `--json`).
A page is also compared with the component it shows, and a date in the types can be the text the browser gets: see
`fellow docs pages`, "The page and its component".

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
