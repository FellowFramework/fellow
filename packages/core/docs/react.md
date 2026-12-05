# React

**Status: React 19.3 (`^19.3.1`) is validated with the `react` template over Fellow's typed API, and there is no `@fellowframework/react` Inertia page adapter yet.** Fellow's `definePage` Inertia pipeline is Vue-only today (see `fellow docs vue`; for Astro sites there is `fellow docs astro`). This page says what works and is verified for React 19.3 now and what is needed for a first-class Inertia adapter, so nobody builds on something that does not exist.

## What works today: the `react` template (React 19.3) and Fellow as the API

Start a React 19.3 SPA paired with a Fellow typed API in one Bun process (`Bun.build` + Nitro 3, same origin, no Vite):

```bash
bunx @fellowframework/cli new studio --template react
```

The `react` template pins `react@^19.3.1`, `react-dom@^19.3.1`, `@types/react@^19.3.0` and `@types/react-dom@^19.3.0` (including the 19.3.1 patch release). Both `fellow dev` (automatic `react/jsx-dev-runtime` transform + pre-bundled shared React chunks) and `fellow build` (`Bun.build` + Nitro 3) are validated with React 19.3.1 in real browsers.

You can also connect any separate React application (Vite, Next.js, React Router) to a headless Fellow API (`fellow new my-api --template api`). Everything on the server side is the same: `defineRoute` contracts, tenant isolation, permissions, validation.

| Need | How |
|---|---|
| Types for the API | `src/fellow.gen.ts` exports `routes` and `Routes` (zero Vue imports) in the `react` template; or `fellow openapi > openapi.json` with any OpenAPI 3.1 generator (`openapi-typescript`) |
| Shared validation | Import Zod schemas from `@fellowframework/core/contracts`: it is browser-safe and has no Vue dependency |
| React 19.3 features | Stable `<ViewTransition>`, `<Fragment ref={...}>`, Trusted Types support and concurrent transitions work out of the box in both `fellow dev` and `fellow build` |
| Sign-in from the browser | Session cookie (`POST /api/accounts/session` from `fellow make:auth`), same origin |
| Mutations with the session | Send the session's CSRF token in `x-csrf-token` (see `fellow docs auth`) |
| Server-to-server calls | `Authorization: Bearer <token>` from `signToken`; bearer requests are exempt from CSRF |
| Errors | JSON body with a stable `code`, `message`, `requestId` and field issues on 422 (see `fellow docs routes`) |

`<fellow-ask>` from `@fellowframework/ask` is a custom element, so it works in React 19.3 as it is: import
`@fellowframework/ask/element` in a client component and write the tag (`fellow docs knowledge`).

Constraints to plan for:

- **Same origin.** Fellow ships no CORS middleware, and the session cookie is `SameSite=Lax`. The `react` template
  serves React and the API from one Nitro origin automatically; for an external React app, use a reverse proxy or copy its build into `public/`.
- **No React form/query hooks yet.** `src/fellow.gen.ts` generates typed `routes` and `Routes` without `@fellowframework/vue`, while `useForm`/`useQuery`/`usePagination` remain Vue-only.
- **No React Inertia pages (`definePage`).** `definePage` renders Vue components; there is no `@fellowframework/react` adapter yet.

## What a first-class adapter needs

The server side is ready for it: pages already speak the Inertia v3 protocol, and `@inertiajs/react@^3.11.0` natively targets React 19+ (`^19.0.0`).
A `@fellowframework/react` adapter keeps `definePage` contracts unchanged and adds three things: the component named by `component`
resolved to a `.tsx` file, React page registration in `src/fellow.gen.ts`, and a generated client with the form and query
helpers as hooks. It is not available yet; the changelog will say when it is.
