# ADR 0029 — The client IP is read from the right of X-Forwarded-For

**Status:** accepted.

## Context

`clientIp()` feeds the IP rate limit (`rateLimit()`, by IP when there is no identity) and the audit trail. With
`FELLOW_TRUST_PROXY=true` it took the **first** entry of `X-Forwarded-For`. That entry is whatever the client sent:
nginx, Traefik, CapRover, load balancers and CDNs append the address they received the request from at the **end**.
A client could put any address first, get a fresh rate-limit counter on every request and choose the IP recorded in
the audit trail.

## Decision

- `FELLOW_TRUST_PROXY` is the number of reverse proxies every request passes through; `true` means one. The client
  IP is the entry that many positions from the right (the last one behind a single proxy). Entries to its left are
  ignored, whoever wrote them.
- A chain shorter than that number was written only by trusted proxies; the leftmost entry is used.
- Unset, `false` or `0` keep the socket address and ignore the header, as before. The variable is part of the
  framework's environment contract: any other value fails `getEnv()` and `fellow doctor`.

## Consequences

- Behind one proxy nothing changes in configuration, and spoofed entries stop working.
- With two proxies (a CDN in front of nginx), `true` now yields the CDN's address: set `FELLOW_TRUST_PROXY=2`.
- A number larger than the real chain trusts an entry the client wrote, for requests that can reach the server
  without passing every proxy; the deployment guide says to count only proxies every request passes through.
