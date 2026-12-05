# React

**Status: there is no `@fellowframework/react` package yet.** Fellow's pages, build pipeline and generated
client are Vue only today (see `fellow docs vue`; for Astro sites there is `fellow docs astro`). This page says what works for a React front end now and what
is needed for a first-class adapter, so nobody builds on something that does not exist.

## What works today: the `react` template and Fellow as the API

Start a React 19 SPA paired with a Fellow typed API in one Bun process (`Bun.build` + Nitro 3, same origin, no Vite):

```bash
bunx @fellowframework/cli new studio --template react
```

You can also connect any separate React application (Vite, Next.js, React Router) to a headless Fellow API (`fellow new my-api --template api`). Everything on the server side is the same: `defineRoute` contracts, tenant isolation, permissions, validation.

| Need | How |
|---|---|
| Types for the API | `src/fellow.gen.ts` exports `routes` and `Routes` (zero Vue imports) in the `react` template; or `fellow openapi > openapi.json` with any OpenAPI 3.1 generator (`openapi-typescript`) |
| Shared validation | Import Zod schemas from `@fellowframework/core/contracts`: it is browser-safe and has no Vue dependency |
| Sign-in from the browser | Session cookie (`POST /api/accounts/session` from `fellow make:auth`), same origin |
| Mutations with the session | Send the session's CSRF token in `x-csrf-token` (see `fellow docs auth`) |
| Server-to-server calls | `Authorization: Bearer <token>` from `signToken`; bearer requests are exempt from CSRF |
| Errors | JSON body with a stable `code`, `message`, `requestId` and field issues on 422 (see `fellow docs routes`) |

`<fellow-ask>` from `@fellowframework/ask` is a custom element, so it works in React as it is: import
`@fellowframework/ask/element` in a client component and write the tag (`fellow docs knowledge`).

Constraints to plan for:

- **Same origin.** Fellow ships no CORS middleware, and the session cookie is `SameSite=Lax`. The `react` template
  serves React and the API from one Nitro origin automatically; for an external React app, use a reverse proxy or copy its build into `public/`.
- **No React form/query hooks yet.** `src/fellow.gen.ts` generates typed `routes` and `Routes` without `@fellowframework/vue`, while `useForm`/`useQuery`/`usePagination` remain Vue-only.
- **No React Inertia pages (`definePage`).** `definePage` renders Vue components; there is no `@fellowframework/react` adapter yet.

## What a first-class adapter needs

The server side is ready for it: pages already speak the Inertia protocol, which `@inertiajs/react` implements.
A React adapter keeps `definePage` contracts unchanged and adds three things: the component named by `component`
resolved to a `.tsx` file, JSX pages in `@fellowframework/build`, and a generated client with the form and query
helpers as hooks. It is not available yet; the changelog will say when it is.
