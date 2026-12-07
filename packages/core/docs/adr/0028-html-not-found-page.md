# ADR 0028 — An HTML error page for browser visits to unknown URLs

**Status:** accepted.

## Context

Since 1.0.0-alpha.20 the Nitro server no longer answers every unknown path with the page shell and `200`
(`renderer: false`): unknown paths and missing assets return a real `404`. That 404 came from Nitro's built-in
handler, which is JSON, so a person who typed a wrong address saw a JSON object. Pages already had an error component,
`fellow/Error`, rendered for errors raised by a page (403, 404 from `errors.notFound()`), and there was no way to
replace it.

## Decision

- `fellowNitro()` registers a Nitro error handler (`nitro-error.ts`). For a `404` on a GET or HEAD request whose
  `Accept` contains `text/html`, outside `/api/`, `/_fellow/` and `/__fellow/`, it answers with the page shell and a
  page object for the error component (`status: 404`, `code: 'http.not_found'`), keeping the status `404`. An Inertia
  visit (`X-Inertia`, an in-app link) gets `409` with `X-Inertia-Location`, so the client loads the URL in full and
  sees the same page. Every other case returns nothing and Nitro's built-in JSON handler answers as before.
- `app.ts` accepts `errorPage: '<module>/<Page>'`. The server puts that name in the page object, both for page errors
  and for unknown URLs, so the Vue and React adapters and SSR resolve it like any other page, inside the app layout.
  The default stays `fellow/Error`.
- The error page gets the shared props of an anonymous visitor (`navigation`, `share()` with `identity: null`), so a
  layout that reads them renders; `auth` and `csrfToken` stay null, as they were for page errors. A `share()` that
  throws is ignored here, so the error page still answers.
- The handler does not write the requested path into the HTML; the page object carries only the path, JSON-escaped like
  every page object.

## Consequences

- API clients, assets and agents keep JSON errors; status codes do not change, so the alpha.20 404 tests still hold.
  The HTML answer carries `Vary: Accept, X-Inertia`.
- A signed-in person sees the error page without their `auth`; a layout must handle `auth: null`.
- One convention for both error kinds: a custom error page is a normal page component with `status`, `code` and
  `message` props.
- An `errorPage` naming a component that does not exist fails in the browser ("Page component not found"); the
  validator does not check it yet.
- Astro sites are not served by this Nitro server; they use Astro's `src/pages/404.astro`.
- Static builds (`--preset static`) have no server: hosts use their own 404 file.
