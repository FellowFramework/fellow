# ADR 0031 — Stored files reach the browser through signed URLs; routes stay JSON

**Status:** accepted.

## Context

- An application stores files with `storage` (uploads, logos, scanned documents), but had no way to give them to a
  browser on the default disk. A route's result is parsed through its `output` schema and sent as JSON, and only
  S3 offered `temporaryUrl` (`storage.unsupported` everywhere else). With `FELLOW_STORAGE=local`, the default, a
  stored file could not be shown at all. One application kept its logo as a `data:` URI of up to 100 KB inside the
  tenant settings, sent on every page, and postponed a feature that shows documents.
- Two shapes were possible: let a handler return a file (a body type, headers and cache declared in the contract), or
  give every disk a temporary URL.

## Decision

- **Routes stay JSON.** A handler never streams a file. The route that decides who may see a file returns a URL to
  it, and the browser downloads from that URL.
- **`storage.temporaryUrl(path, seconds = 300, { download? })` works on every disk.** A disk with its own URLs (S3)
  presigns. Every other disk gets a Fellow URL, `/__fellow/files/<key>?expires=<unix>&signature=<hmac>[&download=]`,
  served by a framework handler from the configured disk. `signedFileUrl(key, ...)` signs a full key for code
  without a tenant context.
- **Signature.** HMAC-SHA256 with `FELLOW_SECRET` over a JSON array of a fixed context string, the full disk key
  (including `tenants/<id>/`), the expiry and the download name, so a key holding line breaks cannot be re-cut into
  another key and expiry; checked in constant time, also against
  `FELLOW_SECRET_PREVIOUS`. The context string keeps a file signature from ever passing for an access token signed
  with the same secret. Lifetimes are 1 second to 7 days, S3's limit.
- **Headers.** Images, PDF, plain text, audio and video are `inline`; everything else (HTML, SVG, unknown types) is
  an `attachment`. Every response carries `nosniff`, a `Content-Security-Policy` with `sandbox`, and
  `Referrer-Policy: no-referrer`, because the file is someone's upload served from the application's own origin.
  One byte range per request is supported.
- **Cacheable URLs.** The expiry is rounded up to a tenth of the lifetime, at most an hour, so the same file asked
  for again within that window gets the same URL and `Cache-Control: private, max-age=<remaining>` lets the browser
  reuse it.

## Consequences

- The same application code runs on the local disk in development and on S3 in production. On S3 the bytes never
  pass through the application.
- Authorization happens once, where the URL is made. Whoever holds the URL downloads the file until it expires, as
  with S3; short lifetimes are the control, and the URL is never stored.
- Fellow's URL is relative, so e-mails need the public origin added. With the local disk, several web instances need
  a shared volume or S3. An Astro site does not mount the handler.
- A route that must compute a file on the fly (a CSV export) stores it first and returns its URL. Returning files
  from handlers can still be added later without changing this.

## Amendment (1.0.0-alpha.30): choosing not to cache

- **Context.** A file deleted or replaced kept showing to whoever had opened it, until the URL expired, because the
  response is cached privately for the URL's lifetime. An application that removes a document posted by mistake
  wants the removal to take effect at the next view.
- **Decision.** `storage.temporaryUrl(path, seconds, { cache: false })` (and `signedFileUrl`) adds `cache=no-store`
  to the URL and the response is `Cache-Control: no-store`. The choice is signed: `no-store` is appended to the
  signed JSON array only when asked, so URLs issued before keep their signature, a `no-store` URL cannot be turned
  into a cacheable one by dropping the parameter, nor the reverse by adding it, and any other value is refused.
  Caching stays the default, because most stored files (logos, photos, attachments) change by getting a new path.
- **S3.** A presigned URL carries no response header Fellow chooses (Bun's `presign` has no `response-cache-control`,
  and S3 sends the object's stored metadata), so with `cache: false` S3 gets a Fellow URL, served by the application
  from the bucket. The option means the same on every disk; the cost on S3 is that those bytes pass through the
  application.
