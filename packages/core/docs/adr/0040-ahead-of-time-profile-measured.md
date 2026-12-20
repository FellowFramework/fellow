# ADR 0040 — Ahead-of-time profile: measured, waiting for Bun 1.5

**Status:** superseded on the profile by [ADR 0044](0044-bun-check-default-and-aot-profile.md), which adds it as an opt-in, and by [ADR 0046](0046-bun-aot-default-delivery.md), which makes `aot` the default delivery profile; measured again on the stable Bun 1.5.0 in [ADR 0043](0043-bun-1-5-minimum.md), with the same conclusion. **Date:** 2026-12-17.

## Context

Bun 1.5, not released yet, adds an experimental ahead-of-time compiler (`bun compile`). The compiled profile of
[ADR 0012](0012-compiled-profile.md) bundles JavaScript that a JIT compiles while it runs. Two things could make the new
compiler a bad fit for Fellow: Nitro emits JavaScript without types, which the compiler uses to generate fast code, and
Zod's compiled validators are built with `new Function`, which an executable without a JIT interprets.

## Evidence

The example application (authentication, tenant, RLS, SQL, output contract) on Bun `1.5.0-canary.1+24ae0c91c`,
linux-x64, PostgreSQL 19 in a local container, 32 connections from one client on the same machine. Medians of 5 rounds
of 4 s, with the order of the variants rotated. "List" is the authenticated listing of 20 documents; "CPU" is the
server's CPU time per request of that listing.

| Variant | Startup | Memory after load | List | CPU | Executable |
|---|---|---|---|---|---|
| `bun .output/server/index.mjs` | 145 ms | 90 MB | 8,103 req/s | 146 µs | none |
| Executable with JIT, from Nitro's output | 146 ms | 94 MB | 7,964 req/s | 148 µs | 161 MB |
| **AoT, from Nitro's output** | 121 ms | 59 MB | 7,576 req/s | 146 µs | 82 MB |
| AoT, from TypeScript, without Nitro | 117 ms | 58 MB | 8,172 req/s | 135 µs | 82 MB |
| AoT from Nitro's output, no code from strings | 120 ms | 58 MB | 6,743 req/s | 164 µs | 82 MB |
| AoT from TypeScript, no code from strings | 116 ms | 56 MB | 7,426 req/s | 150 µs | 82 MB |
| The same, with `--aot-harden=proof-checks,bounds-checks` | 116 ms | 58 MB | 5,296 req/s | 204 µs | 86 MB |

"No code from strings" is `--disallow-code-generation-from-strings=strict` with `FELLOW_ZOD_COMPILE=0`. Every variant
gave the same answers as Bun 1.4.5 in 13 requests (status, type and body: errors 400 to 422, redirects, an Inertia
visit). Built from Nitro's output with code from strings blocked, a second application also ended its streams and
finished its requests on `SIGTERM`.

- The missing types cost little: the gain of compiling from TypeScript (8% of CPU) is close to what the same entry gains
  with the JIT (5%), so most of it comes from leaving Nitro out.
- Less memory is the real gain (37% less after load), then size (half) and startup (17% less). Throughput does not improve.
- Zod's compiled validators are worth keeping even when interpreted: turning them off costs 10% of throughput. Blocking
  code from strings therefore has a price, 11% to 15% less throughput than the JIT executable for the Nitro build.
- The compiled profile needs one change: the line that anchors Nitro's paths uses `require`, which an ES module does not
  have in an AoT executable.

Not measured: server-side rendering, Redis, OpenTelemetry (its SDK is loaded by a name the compiler cannot see), arm64,
long runs, and the minimum CPU of the generated code. The compiler does not cross-compile.

## Decision

- No `aot` profile until Bun 1.5 is released: the compiler is experimental, and its documentation warns that a wrong
  optimization can read or write the wrong memory.
- When it is, compile from Nitro's output, as the compiled profile does. A second server entry without Nitro is not
  justified by 8% of CPU.
- Block code from strings by default in that profile, and label it experimental. Hardening checks stay an option.
- Do not present AoT as a defense against application flaws: it limits what an attacker can do after one. Permissions,
  contracts and row-level security are what prevents them.

## Conditions for reassessment

The release of Bun 1.5; a change in Nitro's output; Zod generating its validators at build time.
