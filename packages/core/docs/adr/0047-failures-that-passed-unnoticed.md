# ADR 0047: What used to pass unnoticed now fails or is said

**Status:** accepted. **Date:** 2026-12-23.

## Context

Reviews of applications built with Fellow found the same pattern in several places: something went wrong and the result
looked right. A message without a configured channel was "sent" to the log, link included. A tenant leak was a field in a
report that the test did not read. A `Response` returned by a handler became `200 {}`. A body with one field repeated
194,000 times was accepted and held the process for 70 seconds.

## Decision

1. **In production, a notification channel nobody configured fails** with `notification.channel_not_configured`, and only
   the name of the notification is logged. Production means `NODE_ENV` or `FELLOW_ENV` equal to `production`; the
   ahead-of-time executable counts as production by itself, `fellow work` does not. Development keeps the log channel.
   `configureNotifications({ mail: logChannel() })` keeps the log on purpose.
2. **A recipient without an address is `ok: false` with `skipped: 'no_address'`**, apart from `error`, because retrying
   does not help.
3. **`checkIsolation()` throws on a leak.** `reportOnly: true` returns the report.
4. **A handler may return a `Response` only when the route declares a `contentType` that is not JSON.** Anywhere else it
   answers `500 contract.output_invalid`: a JSON route promises its output schema to the typed client and to OpenAPI.
5. **`multipart/form-data` stays accepted by every route with a body**, read in linear time and limited to 1000 parts
   (`maxFormParts` per route).

## Alternatives refused

- **Refuse `multipart/form-data` unless the schema asks for a file.** The typed client sends `FormData` on its own, and a
  schema may come from any Standard Schema library, where "asks for a file" cannot be read. With linear time and a limit
  of parts, the same 10 MB body takes under 100 ms.
- **Stop the application at startup when a channel is missing.** Channels are declared by each notification, and an
  application may never send the one that is missing.
- **Refuse every `Response`.** `toSseResponse()` is documented and had no route able to return it.

## Consequences

- Behavior changes for applications that relied on the silent result; each one is in `upgrading.md`.
- A worker started without `NODE_ENV=production` still writes undelivered messages to its log. The image of the deployment
  guide sets it; other setups have to.

## Conditions for reassessment

A way to know that `fellow work` runs in production without the variable; a common way to read "file" from a Standard
Schema.
