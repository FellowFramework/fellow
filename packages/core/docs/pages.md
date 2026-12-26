# Pages

Fellow speaks the [Inertia](https://inertiajs.com) protocol: a page is a server contract (`definePage`) that validates
its props and renders a component on the client. There is no separate API for screens, and no client-side router to
keep in sync.

```ts
// modules/records/routes/documents.index.page.ts
export default definePage({
  id: 'records.documents.index',
  path: '/records/documents',
  component: 'records/documents/Index',      // resolved by the front-end adapter
  props: z.object({ documents: z.array(documentSchema), stats: statsSchema }),
  access: { permission: 'records.document.read' },
  tenant: 'required',
  handler: async () => ({ documents: await listDocuments(), stats: defer(() => documentStats()) }),
})
```

- Props are parsed through `props`, a Zod object (partial reloads validate a subset of it): fields outside the schema never reach the browser. `input.params` and `input.query` accept any Standard Schema, as in routes.
- `defer(fn, group?)` props load after the first paint, in a second request. The component asks for them as optional (`stats?: Stats`): on the first paint they are not there.
- Partial reloads (`router.reload({ only: ['stats'] })`) run only the requested props.
- Every page receives `auth` (subject, name, tenant, permissions, roles), `csrfToken`, `errors` and what `app.ts`'s `share()` returns.
- Unauthenticated visits redirect to `loginPath` (set in `app.ts`) with `?redirect=`.
- Calling `return redirect('/target', 301 | 302)` inside a page `handler` redirects immediately (without validating `props`); cross-origin redirects during Inertia visits emit `409` + `X-Inertia-Location` automatically.
- Other errors render the `fellow/Error` component with the status.
- A browser visit (GET or HEAD accepting `text/html`) to a URL that no page or route handles gets the page shell with
  the same error component and status `404`; an in-app link (`<Link>`) to such a URL loads it in full and shows the
  same page. Paths under `/api/`, `/_fellow/` and `/__fellow/`, other methods and clients that do not ask for HTML
  still get the JSON error.
- A page that answers 4xx during an Inertia visit (a link inside the application, such as a record deleted by someone
  else) returns the error page as an Inertia response with that status: the user sees the error page, not a JSON
  error in a modal. 5xx and 409 are unchanged.
- Your own error page: set `errorPage: '<module>/<Page>'` in `app.ts`. That page receives `status`, `code` and
  `message` as props, for page errors and for unknown URLs, and renders inside the app layout as for an anonymous
  visitor: `navigation` and what `share()` returns for `identity: null` are there, `auth` and `csrfToken` are null
  (ADR 0028).
- The page object is embedded as JSON in `<script type="application/json">`, escaped against injection.
- A changed `version` in `app.ts` forces a full reload (409 + `X-Inertia-Location`).

## The page and its component

Inertia finds the component by its name, when the page is shown, so the compiler checks each of the two and never one
against the other. `fellow check` does (*Preview*): FW-PAGE-004 says what a component asks for and its page does not give, or gives
with another type, with the way to it.

```text
warning FW-PAGE-004 modules/records/pages/documents/Index.vue:6
        The component asks for `documents[].owner.email` (`string`), which the page does not give. Page: modules/records/routes/documents.index.page.ts.
```

What `share()` gives, `auth`, `csrfToken`, `errors` and `navigation` are known, an optional prop is not asked for, and a page that only
redirects shows no component. A `.vue` component is read when the application has Vue's content mapper, as new ones do (`fellow docs vue`).

**A date reaches the browser as text.** Props and the output of a route travel as JSON, on the first visit with SSR too: the
component gets `"2026-12-25T12:00:00.000Z"` where the schema says `z.date()`. New applications say so to the compiler in `app.ts` (*Preview*):

```ts
declare module '@fellowframework/core' {
  interface AppTypes {
    datesAsText: true
    strictForms: true // The fields of a form: `fellow docs vue`, `fellow docs react`
  }
}
```

With `datesAsText`, `api.call(...)`, `useQuery` and the props of a page have `string` where the server has `Date`, and `item.created_at.getTime()` in a
component is an error of the check, not of the person who opens the page. Where a component takes the type of an entity, ask for what
arrives: `AsJson<Document>`, from `@fellowframework/core/contracts`. An application without the declaration keeps the types it had, and
FW-PAGE-004 accepts there a date asked for as `Date` or as text.

## Server-side rendering with hydration (SSR)

Both Vue 3 (`@fellowframework/vue/ssr`) and React 19 (`@fellowframework/react/ssr`) support server-side rendering with
client hydration (`createSSRApp` / `hydrateRoot`) inside Bun and Nitro 3 — no Vite, no Node.js, no separate SSR daemon.

```ts
// app.ts
import { defineApp } from '@fellowframework/core'

export default defineApp({
  ssr: true, // or { enabled: true, strict: true }
})
```

- When `ssr: true` is set in `app.ts`, Nitro renders first visits on the server using the project's generated `pages`
  map (`src/fellow.gen.ts`) and injects `<Head>` tags plus `<div data-server-rendered="true" id="app">...</div>`.
- On the browser, `createFellowApp` automatically detects `data-server-rendered` and hydrates (`createSSRApp` in Vue,
  `hydrateRoot` in React) instead of replacing the DOM.
- For custom SSR layouts, plugins or React providers, export a `createFellowSsr({ pages, layout, ... })` renderer from
  `src/ssr.ts` (Vue) or `src/ssr.tsx` (React).
- If a component throws during SSR (for example by touching `window`), Fellow logs `page.ssr.fallback` and falls back to
  client rendering unless `ssr: { strict: true }` is set.
- Override SSR per page with `ssr: false` (client-only even when `ssr: true` in `app.ts`) or `ssr: true` (opt a single
  public/SEO page into SSR even when global SSR is off).
- `document.body` continues to work for lightweight static-HTML overrides and `--preset static` exports without hydration.

## Content readable without JavaScript: `document`

Pages render in the browser, so a first visit normally returns the shell and the page object. A page whose
content must be read by crawlers, agents or browsers without JavaScript declares `document`: the server puts
its parts in the HTML of the first visit, built from the validated props.

```ts
import { definePage, escapeHtml, z } from '@fellowframework/core'

export default definePage({
  id: 'docs.topics.show',
  path: '/docs/:topic',
  component: 'docs/Topic',
  input: { params: z.object({ topic: z.string() }) },
  props: z.object({ title: z.string(), html: z.string() }),
  access: 'public',
  tenant: 'none',
  handler: ({ input }) => loadTopic(input.params.topic),
  document: ({ props }) => ({
    title: `${props.title} · Docs`,                                              // replaces <title>, escaped
    head: `<meta name="description" content="${escapeHtml(props.title)}">`,     // appended to <head>, trusted
    body: `<main><article>${props.html}</article></main>`,                       // inside <div id="app">, trusted
  }),
})
```

- `head` and `body` are trusted HTML: escape every value with `escapeHtml`. `title` is escaped for you. Any `<meta name="...">`, `<meta property="...">` or `<link rel="canonical">` tag emitted in `document.head` (or SSR `<Head>`) replaces the matching default tag from `index.html` instead of producing duplicates.
- Multiple pages can share the same Vue/React page component (`fellow make:page <module>/<Name> --path /p/:code --component <module>/<Existing>`). For UI widgets shared across modules without crossing module boundaries (`FW-ARCH-001`), place shared components in `src/components/`.
- There is no hydration: the component replaces `body` when it mounts. Render the same content in both, for
  example by passing the rendered HTML as a prop.
- `document` runs only on first visits, never on Inertia navigations, and does not see deferred props.

### Static export

`fellow build --preset static` writes the site to `.output/public` with no server: every page with
`access: 'public'`, `tenant: 'none'` and no path parameters becomes an HTML file, and the links found in what
those pages render (`document.body`) are followed, which reaches the pages with parameters. A broken link fails
the build. `/docs/vue` is written as `docs/vue.html`, so the host must serve `x.html` at `/x` (Cloudflare Pages,
Netlify and GitHub Pages do; nginx needs `try_files $uri $uri.html`). In a static site use plain `<a href>`
links: there is no server to answer Inertia navigations.

## Front ends

The server side of `definePage` speaks the Inertia protocol and is independent of the UI library. How each front
end integrates with Fellow today:

| Front end | Today | Guide |
|---|---|---|
| **Vue 3** | First-class page adapter (`@fellowframework/vue`, `@fellowframework/build`): compiles `modules/*/pages/*.vue`, opt-in SSR with `createSSRApp` hydration (`@fellowframework/vue/ssr`), generates `src/fellow.gen.ts` (`pages` and typed `api`) and provides `useForm`, `useQuery`, `usePagination`, `useAuth` and `subscribeChannel` over `@inertiajs/vue3` v3 | `fellow docs vue` |
| **Astro** | Static and Bun-hosted Astro sites (`@fellowframework/astro`): write `.astro` pages, call Fellow routes with `fellowEndpoint`, load framework docs and generate agent routes | `fellow docs astro` |
| **React 19** | First-class page adapter (`@fellowframework/react`, `@fellowframework/build`): compiles `modules/*/pages/*.tsx` with `Bun.build` (no Vite), opt-in SSR with `hydrateRoot` hydration (`@fellowframework/react/ssr`), generates `src/fellow.gen.ts` (`pages` and typed `api`) and provides `createFellowApp`, `useForm`, `useQuery`, `usePagination`, `useAuth` and `useChannel` over `@inertiajs/react` v3 | `fellow docs react` |

In every front end, browser code may import schemas from `@fellowframework/core/contracts` (browser-safe) and never
server code (FW-ARCH-004).
