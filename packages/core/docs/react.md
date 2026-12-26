# React

React 19.3 (`^19.3.1`) is a first-class front end for Fellow applications. `@fellowframework/react` renders pages over the
[Inertia](https://inertiajs.com) v3 protocol (`@inertiajs/react@^3.11.0`) and gives React components a client and hooks
typed directly from the server contracts. `@fellowframework/build` compiles `.tsx` pages and dependencies with `Bun.build`
and Nitro 3: no Vite, no Node.js, no Next.js.

```bash
bunx @fellowframework/cli@latest new studio --frontend react # add --template saas for multi-tenant auth (--template react also works)
cd studio && bun install
bun fellow types && bun fellow doctor
bun fellow check --tests && bun fellow dev
```

## How a screen is made

| Piece | File | Role |
|---|---|---|
| Page contract | `modules/<module>/routes/<name>.page.ts` | `definePage`: path, access, tenant, props schema, handler |
| Component | `modules/<module>/pages/<Name>.tsx` | React 19 component receiving the validated props |
| Entry | `src/main.tsx` | `createFellowApp({ pages })` boots React 19 over Inertia v3 |
| Generated | `src/fellow.gen.ts` | `pages` (one lazy `.tsx` import per component) and `api` (typed client) |

`fellow make:page <module>/<Path>` (for example `records/documents/Show`), `fellow make:resource ... --page`, and
`fellow make:auth` automatically generate `.tsx` components wired to `@fellowframework/react` when the project uses React.
`fellow dev` regenerates `src/fellow.gen.ts` whenever route files change.

The index page of `make:resource ... --page` has a create form with one control per field: lists (`strings`,
`uuids`) are a text input split on commas, `json` a textarea that keeps the text until it parses (the schema then
reports invalid JSON on the field). These controls are a starting point, not a list editor or a JSON editor.

```tsx
// src/main.tsx
import { createFellowApp } from '@fellowframework/react'
import { pages } from './fellow.gen'

void createFellowApp({ pages, title: (title) => (title ? `${title} · Studio` : 'Studio') })
```

`createFellowApp` also accepts `layout` (default layout component or callback for every page), `wrap` (wrap the root tree
with context providers), `strict` (`true` by default for `<StrictMode>`) and `progress` (`false` or `{ color }`).

## What `@fellowframework/react` exports

| Export | Use |
|---|---|
| `createFellowApp` | Boot React 19 over Inertia v3 (`createRoot` + CSRF sync + built-in `fellow/Error`, replaced by the page named by `errorPage` in `app.ts`, `fellow docs pages`) |
| `useAuth()` | `auth`, `isAuthenticated`, `can(permission)` for presentation; the server authorizes again |
| `useForm(api, routeId, initial, { schema, onSuccess })` | Form hook bound to a route: `data`, `setData`, `errors`, `errorCode`, `processing`, `submit`, validates with the shared Zod schema and maps 422 issues to fields |
| `localDateTime(value)`, `dateTimeOf(event)` | The two ways of `<input type="datetime-local">`: an instant in the zone of the person, and what the person typed as an instant |
| `useQuery(api, routeId, args)` | Loads a GET route and reloads when the arguments change, aborting stale requests: `data`, `error`, `loading`, `refresh()` |
| `usePagination(api, routeId, { limit, query })` | Offset pagination over a list route returning `{ items }`: `items`, `page`, `hasPrevious`, `hasNext`, `next()`, `previous()` |
| `createClient`, `ApiError` | The typed client behind `api`; `ApiError` has `code`, `status`, `requestId`, `fieldErrors` |
| `useChannel`, `subscribeChannel` | Real-time Server-Sent Events channels (`/__fellow/events`, see `fellow docs operations`) |
| `ErrorPage` | Built-in error component (`@fellowframework/react/Error`) |
| `Head`, `Link`, `router`, `usePage`, `Deferred`, `WhenVisible`, `useHttp`, `usePoll`, `usePrefetch`, `useRemember`, `setLayoutProps`, `resetLayoutProps` | Re-exported from `@inertiajs/react` v3 |

```tsx
import { Head, useAuth, useForm, usePagination } from '@fellowframework/react'
import { documentInputSchema } from '~/modules/records/entities/document'
import { api } from '~/src/fellow.gen'

export default function Index({ title }: { title: string }) {
  const { can } = useAuth()
  const list = usePagination(api, 'records.documents.list', { limit: 20 })
  const form = useForm(api, 'records.documents.create', { title: '' }, {
    schema: documentInputSchema,
    onSuccess: () => {
      form.reset()
      void list.refresh()
    },
  })

  return (
    <>
      <Head title={title} />
      <main className="page">
        <h1>{title}</h1>
        {can('records.document.create') && (
          <form onSubmit={(e) => { e.preventDefault(); void form.submit() }}>
            <input value={form.data.title} onChange={(e) => form.setData('title', e.target.value)} />
            <button type="submit" disabled={form.processing}>Create</button>
          </form>
        )}
      </main>
    </>
  )
}
```

With `strictForms: true` in `AppTypes` (`app.ts`, as new applications have it), the fields of `form.data` are those of the route's body and those the
form starts from, so a misspelt one is an error. A number or a date that starts empty starts as `null`: until it is filled it may be `null` or `''`,
which is what a browser gives when a number is cleared, and the schema refuses it on the field. One handler for all the inputs is
`form.setData((previous) => ({ ...previous, [event.target.name]: event.target.value }))`. A form that does not follow the body of its route says its
own types: `useForm(api, routeId, initial as never)`. Without `strictForms`, `form.data` takes any name, as it always did.

A field that started as `null` and was cleared is sent as `null`, with either.

## Showing stored files

A page shows an uploaded file (a logo, a scanned document) through a URL its props carry: the page handler returns
`storage.temporaryUrl(path)` and the component uses it as is, `<img src={logoUrl} />` or `<a href={minutesUrl}>`.
Nothing React-specific is involved; the URL is signed for the local disk and presigned on S3
(`fellow docs services`).

## Calling routes imperatively (`api.call`)

When triggering a route outside a form or query hook (for example from a button click, effect, or callback), call `api.call(routeId, args)` directly — inputs and return types are inferred from `src/fellow.gen.ts` and the session CSRF token is sent automatically:

```tsx
import { ApiError } from '@fellowframework/react'
import { api } from '~/src/fellow.gen'

async function publishDocument(id: string) {
  try {
    const updated = await api.call('records.documents.publish', {
      params: { id },
      body: { notify: true },
    })
    return updated
  } catch (error) {
    if (error instanceof ApiError) console.error(error.code, error.status)
    throw error
  }
}
```

## Using a separate React app (headless API)

You can still connect an external React app (Next.js, React Router, Vite) to a headless Fellow API
(`fellow new my-api --template api`). Import schemas from `@fellowframework/core/contracts` (browser-safe), generate
OpenAPI 3.2.1 with `fellow openapi`, and host on the same origin (or behind a reverse proxy) when using session cookies.

`<fellow-ask>` from `@fellowframework/ask` is a custom element and works directly inside React 19.3: import
`@fellowframework/ask/element` and render `<fellow-ask>` (`fellow docs knowledge`).

## Rules the validator enforces

- `.tsx` page components import schemas from `@fellowframework/core/contracts` (browser-safe) or entity files, never
  server code (FW-ARCH-004).
- Every `definePage` component exists under `modules/<module>/pages/<Path>.tsx` (FW-PAGE-001).
- `src/fellow.gen.ts` matches the route and page contracts (FW-GEN-003): run `fellow types`, or let `dev`/`build` do it.
  `fellow dev` regenerates it when a route file or a page component is added or removed.

## Type checking

Pages and components are `.tsx`: `fellow check` runs the application's TypeScript 7.1 over all of them, props and JSX
included, with no plugin. `bun fellow inspect <file> --refs` shows the resolved types of what a file exports and where
each export is used.

## Rendering and SSR with hydration

By default React pages render in the browser (React 19.3 features including `<ViewTransition>`, `<Fragment ref={...}>`,
and Trusted Types work in both `fellow dev` and `fellow build`).

To enable **server-side rendering with React 19 `hydrateRoot` hydration** on first visits, set `ssr: true` in `app.ts`
(or export `createFellowSsr({ pages, layout, wrap, title })` from `src/ssr.tsx` using `@fellowframework/react/ssr`).
For lightweight static HTML without hydration or `--preset static` exports, declare `document` on `definePage` (`fellow docs pages`).

## Streaming AI responses

Consume SSE streams from `agent.stream()` + `toSseResponse()` with the `useAiStream(url, options)` hook from
`@fellowframework/react/ai`. It uses POST `fetch()` + `ReadableStream` with automatic `x-csrf-token` headers and
`stop()` abort handling (`fellow docs ai`).

Read next: `fellow docs pages`, `fellow docs routes`, `fellow docs auth`, `fellow docs ai`.
