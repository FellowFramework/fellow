# ADR 0030 — Client files are cached for a year, and stylesheet fonts are files

**Status:** accepted.

## Context

- Bun's bundler inlines small assets that a stylesheet names with `url()` as `data:` URLs. For fonts that is a
  loss: a `@font-face` set split by `unicode-range` (latin, latin-ext, cyrillic...) or offered in two formats ends up
  inside the main stylesheet, so every visitor downloads every subset and format before the first render. One
  application saw its stylesheet grow from about 52 KB to 154 KB with eight font files. Bun has no option to turn this
  off, and the `file` loader does not change it.
- The server sent `public/_fellow/` files (hashed scripts, stylesheets and assets) with no `Cache-Control`, so
  browsers revalidated them on every visit.

## Decision

- `fellow build` writes each font a stylesheet names with a relative URL (`.woff2`, `.woff`, `.ttf`, `.otf`, `.eot`,
  in `.css`, Sass and Vue `<style>`) to `public/_fellow/assets/<name>-<hash>.<ext>` and points the URL at it. The hash
  comes from the content. Fonts imported from scripts keep Bun's file loader; other assets keep Bun's behaviour.
- Production servers send `/_fellow/*` with `Cache-Control: public, max-age=31536000, immutable` (Nitro's public
  asset `maxAge`); misses there are `404` with `no-store`. Other `public/` files are unchanged.

## Consequences

- The render-blocking stylesheet holds only CSS; the browser fetches the fonts it needs, once, and returning
  visitors fetch nothing under `/_fellow/` until a deploy changes a name.
- A font file costs one request; with HTTP/2 and the long cache this is cheaper than inlining for every visitor.
- In dev, stylesheets reach the page as `<style>` elements, so relative `url()`s are pointed at the file on the dev
  server; the dev server serves only application files (no dotfiles, `node_modules`, `storage`, build output, keys).
