# Cache, storage, notifications, configuration and factories

## Cache

`cache.get/set/delete/remember/increment/add` is scoped to the current tenant (`fellow:t:<tenant>:`);
`cache.global` is shared. The store is in memory by default and Redis with `FELLOW_CACHE=redis` and `REDIS_URL`
(through `Bun.RedisClient`). Tests always use memory.

## Storage

`storage.put/get/exists/delete/list/temporaryUrl` keeps files under `tenants/<tenant>/` and requires a tenant;
`storage.global` uses `global/`. Disks: local (`FELLOW_STORAGE_PATH`, default `./storage`) and S3-compatible
(`FELLOW_STORAGE=s3`, via `Bun.S3Client` and the usual `S3_*` variables). Paths with `..` are rejected.

Uploads: `validateUpload(file, { maxBytes, types })` checks the size and the type **detected from the bytes**
(PNG, JPEG, GIF, WebP, PDF, ZIP, text), not the declared one. Store with `safeFileName(file.name)` or a generated key.

### Showing a stored file in the browser (`temporaryUrl`)

A route answers JSON, so a file never comes back from a handler. The route returns a **temporary URL** instead,
and the browser downloads the file from it directly. The same code works on every disk:

```ts
// modules/settings/services/logo.ts
import { safeFileName, storage, validateUpload } from '@fellowframework/core'

export async function saveLogo(upload: unknown): Promise<string> {
  const { file, type } = await validateUpload(upload, { maxBytes: 2_000_000, types: ['image/png', 'image/jpeg', 'image/webp'] })
  const path = `logos/${safeFileName(file.name)}` // keeps the extension: it decides the Content-Type on the local disk
  await storage.put(path, file, { contentType: type })
  return path // store the path in your table, never the URL
}

export function logoUrl(path: string): string {
  return storage.temporaryUrl(path, 24 * 3600) // valid for a day
}
```

```ts
// a page's props, or a route's output: { logoUrl: logoUrl(settings.logoPath) }
```

```vue
<img :src="logoUrl" alt="Logo" />
```

- **S3** presigns the URL itself: the browser downloads from the bucket, and the application never streams the
  bytes.
- **Every other disk** (the local disk, `memoryDisk` in tests, your own `StorageDisk` without `temporaryUrl`) gets
  a URL signed by Fellow, `/__fellow/files/<key>?expires=…&signature=…`. Fellow serves it from the configured disk,
  checks nothing but the signature and the expiry (no session, no tenant header), and streams the file.
- **The URL is the permission.** Whoever holds it downloads the file until it expires, like an S3 presigned URL. Keep
  lifetimes as short as the screen needs: the default is 300 seconds, the maximum 7 days (S3's limit too).
  Generate the URL where you already checked that the caller may see the file: in the route or page that returns it.
- **Download under a name:** `storage.temporaryUrl(path, 300, { download: 'Minutes 2026-12-08.pdf' })` sends
  `Content-Disposition: attachment` with that name (UTF-8 names work), on S3 and on Fellow's URLs alike.

What Fellow's URL sends (the local disk and other disks without their own URLs):

| | |
|---|---|
| Shown in the browser (`inline`) | PNG, JPEG, GIF, WebP, AVIF, PDF, plain text, MP3/Ogg/WAV/WebM audio, MP4/WebM/Ogg video |
| Always a download (`attachment`) | everything else, including HTML, SVG and files without a known extension |
| `Content-Type` | from the stored file: its extension on the local disk, the `contentType` given to `put` on the memory disk |
| `Content-Security-Policy` | `default-src 'none'; …; sandbox`: an uploaded file never runs as a page of your origin |
| `Cache-Control` | `private, max-age=<seconds until the URL expires>`; `Referrer-Policy: no-referrer` |
| Ranges | one byte range per request (`206`), so video and audio seek and large PDFs open page by page |
| Errors (JSON, `no-store`) | `403 storage.url_invalid` (tampered or for another file), `403 storage.url_expired`, `404 storage.not_found` |

The expiry is rounded up to a tenth of the lifetime (at most an hour), so a page rendered again within that
window gets the **same** URL and the browser reuses its cached copy: a logo on every page is downloaded once. A
URL may therefore live up to 10% longer than asked. URLs signed before a `FELLOW_SECRET` rotation keep working
while the old secret is in `FELLOW_SECRET_PREVIOUS`; removing it invalidates them.

Limits, said plainly:

- Fellow's URL is **relative** to the application (`/__fellow/files/...`). In an e-mail or for another site, make it
  absolute with the application's public origin: `new URL(url, 'https://app.example.com').href`. S3 URLs are
  already absolute.
- The local disk serves what is on **this** server's disk. With several web instances, use S3 (or a volume every
  instance mounts); otherwise a URL works on one instance and answers `404` on the others.
- `signedFileUrl(key, seconds, options)` signs a full disk key (`tenants/<id>/...` or `global/...`) without a tenant
  context, for jobs and scripts. Prefer `storage.temporaryUrl`, which adds the prefix and uses S3's own URL.
- Fellow's files route lives in Fellow's Nitro server (dev, `bun` builds, the compiled profile) and in test apps
  (`app.request('GET', url)`). An Astro site does not mount it (`fellow docs astro`).

## Notifications

```ts
export default defineNotification({
  name: 'records.document.assigned',
  payload: z.object({ title: z.string() }),
  channels: {
    mail: (p) => ({ subject: `New document: ${p.title}`, text: p.title }),
    database: (p) => ({ title: p.title }),
  },
})

await notify({ subject: user.id, email: user.email }, assigned, { title })
```

Channels: `logChannel` (default), `databaseChannel` (in-app, `fellow_notifications`, tenant-isolated;
`listNotifications`, `markNotificationRead`), `smtpChannel({ url, from })`, `webhookChannel({ url })` for SMS and
WhatsApp gateways, `memoryChannel` (tests: `app.notifications`). Configure them in `app.ts`'s `boot` with
`configureNotifications`. A failing channel does not stop the others. Notifications run inline by default; dispatch a
background job (`fellow docs operations`) when mail or webhook delivery should be asynchronous with retries.

## Module configuration

```ts
export default defineConfig({ module: 'records', schema: z.object({ RECORDS_PREFIX: z.string().default('PROT') }) })
```

Variables must start with the module id in upper case (FW-CONFIG-002). `config()` returns the parsed values
or throws `config.invalid` listing every problem; `config.check()` returns the issues without throwing.
`fellow doctor` runs `check()` for every module that has a `config.ts`, so a required variable left empty shows up
as a failed `config <module>` check (exit code 3) before a request fails with `config.invalid`. `config()` keeps the
first values it read: in tests, see `fellow docs testing`.

## Factories

```ts
export default defineFactory(document, ({ sequence }) => ({ title: `Document ${sequence}`, status: 'open' }))
await runAsTenant(tenant, () => documentFactory.createMany(3))
```

Values are deterministic (`sequence`); rows are always created in the current tenant.
