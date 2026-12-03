# Astro

**Status: there is no Astro integration.** Fellow does not run inside Astro and does not render `.astro`
components. This page says how the two fit together today.

## Content sites without Astro

For documentation and landing pages, Fellow itself can produce a static site: pages declare `document` (the
HTML that crawlers and agents read) and `fellow build --preset static` writes one HTML file per public page into
`.output/public`, ready for any static host. See `fellow docs pages` and `fellow docs deployment`.

## An Astro site in front of a Fellow application

Astro is a good fit for a marketing or content site that reads data from a Fellow application.
https://fellow.run is one: an Astro site whose `/docs` pages are rendered from the `docs/` directory of the
installed `@fellowframework/core`, so upgrading the dependency updates the documentation.

| Need | How |
|---|---|
| The framework documentation as content | Read the Markdown files in `node_modules/@fellowframework/core/docs` |
| Data at build time or in server endpoints | Call the Fellow API with `Authorization: Bearer <token>` (`signToken`, or `fellow token` in development) |
| Types | `fellow openapi > openapi.json`, then any OpenAPI 3.1 generator |
| Shared validation in islands | Zod schemas from `@fellowframework/core/contracts` (browser-safe) |
| Signed-in areas | Keep them in the Fellow application (Vue pages); link to them from the Astro site |

Constraints to plan for:

- **Same origin for browser calls.** Fellow ships no CORS middleware; islands that call the API from the browser
  need the Astro site and the API under one origin (a reverse proxy).
- **Keep the token on the server.** A bearer token used at build time or in Astro endpoints must never reach
  client-side code.
- **Tenant comes from the identity.** The token decides the tenant; a public site normally uses a token with
  read-only permissions for one tenant.

## What an integration needs

A typed client usable outside Vue, which is the same work a React adapter needs (see `fellow docs react`), and a
way to share the session between the Astro site and the Fellow application. Neither is available yet; the
changelog will say when it is.
