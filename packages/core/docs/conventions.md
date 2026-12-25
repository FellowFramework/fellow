# Conventions

A Fellow application is a set of business modules on top of Nitro 3 (server), Bun (runtime), PostgreSQL 19 (recommended default; PostgreSQL 14+ with `FORCE ROW LEVEL SECURITY` also works), and Vue 3, React 19, Astro or a headless API on the front end.

## Project layout

```
index.html                Page shell template; its module script names the client entry (src/main.ts or src/main.tsx).
app.ts                    Application configuration (defineApp).
public/                   Static files served at the site root (favicon, fonts, images). Stylesheets refer to them by root-relative URL (url("/fonts/brand.woff2")), kept as written by `fellow dev` and `fellow build`.
src/                      Front-end entry (src/main.ts or src/main.tsx; optional src/ssr.ts or src/ssr.tsx), application-wide shared UI components (src/components/), and generated src/fellow.gen.ts (typed client, pages map).
modules/<id>/
  module.ts               Manifest: id, version, dependencies, permissions.
  public.ts               The only file other modules may import.
  entities/<entity>.ts    Schema, table and what people search by (defineEntity).
  services/<name>.ts      Business rules and data access.
  routes/<name>.ts        HTTP contracts (defineRoute) and page contracts (definePage). Thin: validate, authorize, call a service.
  pages/<Name>.vue|.tsx   Vue 3 or React 19 page components.
  events/<name>.ts        Typed, versioned events (defineEvent).
  migrations/NNNN_x.sql   SQL migrations owned by the module.
  tests/<name>.test.ts    bun:test tests.
```

## Stylesheets and static files

- A font a stylesheet names with a relative URL (`url("./fonts/inter-latin.woff2")`, in a `.css`, Sass file or Vue
  `<style>`) becomes its own file in `public/_fellow/assets/`, with a content hash in the name. It is never inlined into
  the stylesheet as a `data:` URL: the browser fetches only the subsets `unicode-range` asks for and only the first
  format it supports. Other small assets (icons, images) may still be inlined by Bun.
- Files in `public/` are referred to by root-relative URL (`url("/favicon.svg")`) and kept as written.
- Everything under `/_fellow/` is sent with `Cache-Control: public, max-age=31536000, immutable` (see
  `fellow docs deployment`); a changed file gets a new name, so visitors never get a stale copy.
- `fellow dev` serves the application's own files to the browser, never dotfiles or dot-directories (`.env`, `.git`),
  `node_modules`, the root `storage/`, build output, keys or certificates.

## Naming

- Module ids, entities and fields: lowercase `snake_case`.
- Route id: `<module>.<resource>.<action>` (`records.documents.create`).
- Permission: `<module>.<entity>.<action>` (`records.document.create`). Declared in the manifest.
- Event: `<module>.<entity>.<fact>` in the past tense (`records.document.created`).
- Table: `<module>_<plural>` (`records_documents`).
- Error code: `<module>.<entity>.<problem>` (`records.document.not_found`).

## Ids with a type of their own

The generators give the id of each entity its own type, so the id of one entity does not compile in the place of
another's:

```ts
// modules/records/entities/document.ts
export const documentId = z.uuid().brand<'records.document'>()
export type DocumentId = z.infer<typeof documentId>
```

Use `documentId` in the contracts that take the id (`params: z.object({ id: documentId })`, which `make:route` writes for
the entity its path names) and `DocumentId` in the services. The contract gives the type once it has validated the value, `sql<Document>` returns rows that already have it,
and `documentId.parse(text)` is for everything else. Nothing changes at run time, in the JSON or for the typed client,
which still sends text.

## Sources of truth

Nothing is declared twice. The manifest holds what cannot be derived (identity, version,
dependencies, permissions). Routes, entities, events and migrations are discovered from files.
`fellow intel` builds the project map from them, so it can never drift from the code.

## Environment

Validated on first use. `fellow doctor` reports problems, in these variables and in every module's `config.ts`.

- `DATABASE_URL`: PostgreSQL URL. The role must not be SUPERUSER or BYPASSRLS.
- `FELLOW_SECRET`: at least 32 characters; signs access tokens.
- `FELLOW_DB_POOL_MAX`: pool size, default 10. The other connections of a process: `fellow docs deployment`, Connections.
- `FELLOW_DB_QUERY_TIMEOUT_MS`: optional query timeout in milliseconds (default `0`, disabled). When set, timed-out
  queries are canceled with Bun 1.5's `query.cancel()` (without dropping the connection) and fail with HTTP 503
  `db.timeout`. Readiness checks (`dbHealth()`) default to a 3 000 ms timeout.
