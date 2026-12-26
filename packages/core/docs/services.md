# Cache, storage, notifications, configuration and factories

## Cache

`cache.get/set/delete/remember/increment/add/take` is scoped to the current tenant (`fellow:t:<tenant>:`);
`cache.global` is shared. The store is chosen by `FELLOW_CACHE`:

| `FELLOW_CACHE` | Use it when | What it is |
|---|---|---|
| `memory` (default) | one web process | A map in the process: the fastest, shared with nobody |
| `postgres` | several web processes | The `fellow_cache` table of your own database, shared by all of them: no extra service |
| `redis` | no database, or a volume PostgreSQL should not carry | A server that speaks the Redis protocol, at `REDIS_URL`: [Redis](https://redis.io), [Valkey](https://valkey.io) or [KiviDB](https://kividb.io) |

Of the requests of one process that miss the same key at once, `remember()` lets one compute, and the others wait for it. When it fails, each of the others computes by itself. Inside `transaction()` nobody waits, because who waits there keeps a connection.

`redis` is the name of the protocol, not a preference: Fellow uses it through `Bun.RedisClient`, and the same tests pass
against Redis 6 and 7, Valkey 9 and KiviDB 1.3. Mind the licenses: Valkey is BSD, KiviDB is AGPLv3, and Redis depends on the
version. For atomic rate-limit counters, the Redis store uses Bun 1.5's `increx` (`INCREX ... BYINT 1 EX <ttl> ENX`)
on Redis 8.8+ / Valkey 9.2+, and falls back once to an atomic single-round-trip Lua `EVAL` on older servers. When the server
goes away, commands wait for it for two seconds, fail at once after that, and work again as soon as it answers.

**For what is used once,** `cache.take(key)` (*Preview*) returns the value and deletes it in one step. Of all who ask at the
same time, in any process, one gets it and the others get `null`: a login ticket, the `state` of a sign-on, a download link.
`get` followed by `delete` would let two in.

```ts
await cache.global.set(`ticket:${ticket}`, { userId }, 60)   // the first system writes it, valid for a minute
const login = await cache.global.take<{ userId: string }>(`ticket:${ticket}`)
if (!login) throw errors.unauthenticated()
```

A store of your own (`configureCache`) may implement `take` too. Without it, Fellow uses `add` as a lock around the reading.

Rate limits count in this store, so with several web processes in `memory` each one allows the whole limit.
The PostgreSQL store opens up to 4 connections per process besides the pool, so a cache call inside a transaction never
waits for a connection another transaction holds. The table is unlogged: a database crash empties it, like restarting a
cache server, expired entries are deleted as the application writes, and `fellow backup` leaves its contents out. It needs the core migration `0010_cache`
(`fellow migrate`). Any other value of `FELLOW_CACHE` is an error. Tests always use memory.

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
- **Not cached:** by default the browser keeps the file until the URL expires, so a file deleted or replaced keeps
  showing to whoever already opened it, for up to the URL's lifetime. When that matters (a document posted by
  mistake, a file replaced under the same name), pass `{ cache: false }`: the response is `Cache-Control: no-store`
  and every view downloads the file again. The choice is part of the signature, so it cannot be stripped from the
  URL. On S3 a presigned URL cannot carry it (the bucket sends the object's stored headers), so `cache: false` gets a
  Fellow URL instead, which streams the file from S3 through the application.

What Fellow's URL sends (the local disk and other disks without their own URLs):

| | |
|---|---|
| Shown in the browser (`inline`) | PNG, JPEG, GIF, WebP, AVIF, PDF, plain text, MP3/Ogg/WAV/WebM audio, MP4/WebM/Ogg video |
| Always a download (`attachment`) | everything else, including HTML, SVG and files without a known extension |
| `Content-Type` | from the stored file: its extension on the local disk, the `contentType` given to `put` on the memory disk |
| `Content-Security-Policy` | `default-src 'none'; …; sandbox`: an uploaded file never runs as a page of your origin |
| `Cache-Control` | `private, max-age=<seconds until the URL expires>`, or `no-store` with `cache: false`; `Referrer-Policy: no-referrer` |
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
- Fellow's files route lives in Fellow's Nitro server (dev, `aot`/`compiled` executables, `bun` builds) and in test apps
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

A mail renderer returns a `MailMessage`: `subject`, `text` and optionally `html`, plus

| Field | What it does |
|---|---|
| `replyTo` | Where replies go, such as the person who triggered the message: `'Ana <ana@example.com>'` |
| `from` | Sender of this message (`'Name <address>'` or an address) instead of the channel's `from`; the mail provider must accept it |
| `headers` | Extra headers, such as `{ 'X-SES-CONFIGURATION-SET': 'tracking' }` |
| `attachments` | `{ filename, content, contentType?, contentId? }[]`; `content` is a string or bytes (`Uint8Array`). With `contentId: 'logo'` the image goes inside the message, where `html` has `<img src="cid:logo">` (*Preview*) |

```ts
mail: (p, recipient) => ({
  subject: `Invitation: ${p.room}`,
  text: `Join ${p.room} at ${p.url}`,
  replyTo: p.hostEmail,
  attachments: [{ filename: 'invite.ics', content: p.ics, contentType: 'text/calendar; method=PUBLISH' }],
}),
```

A calendar invitation is an `.ics` attachment: `method=PUBLISH` for an event to add to the calendar, `method=REQUEST`
for a meeting that asks for an answer (with `ORGANIZER` and `ATTENDEE` lines in the file). Before any channel
receives it, the message is checked (`checkMailMessage`): a line break in `replyTo`, `from` or a header value is
refused (nodemailer would fold it into a garbled address, and a channel of your own might pass it on as a new header),
as are header names that are not valid and headers the message sets itself (`From`, `To`, `Reply-To`, `Subject`,
`Content-Type`...: use the fields). The subject is not checked; nodemailer folds its line breaks into spaces. A refused message shows up as a failed
channel in `notify`'s result and in the log, like any other delivery failure. `smtpChannel` sends every field, to
`Name <address>` when the recipient passed to `notify` has a `name` (quoted or encoded as needed; line breaks in a
stored name become spaces, and delivery always goes to the address alone);
`logChannel` logs attachments by name and size, never their content. Write your own channel against the exported
`Channel`, `Delivery` and `MailMessage` types.

`notify` returns one result per channel: `{ channel, ok, error?, skipped? }`. `ok: true` means the channel accepted the
message. `ok: false` with `skipped: 'no_address'` means nothing was sent because the recipient has no `email` (mail) or
`phone` (SMS, WhatsApp): a job that retries on failure should not retry it, since the next attempt ends the same way.

```ts
const results = await notify(recipient, invited, { link })
if (results.some((result) => !result.ok && !result.skipped)) throw new Error('Delivery failed') // the job tries again
```

**A channel nobody configured** writes the whole message to the log in development. In production (`NODE_ENV` or
`FELLOW_ENV` is `production`) it fails with `ok: false` and logs only the notification's name: invitation and password
links must not reach the log, and a missing `SMTP_URL` must not look like a sent e-mail. `logChannel()` configured by
hand logs the text everywhere.

Channels: `logChannel` (default in development), `databaseChannel` (in-app, `fellow_notifications`, tenant-isolated;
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
