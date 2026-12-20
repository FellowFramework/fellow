# ADR 0043 — Bun 1.5 is the minimum; ahead-of-time compilation stays an option

**Status:** accepted; the two points it left open were decided in [ADR 0044](0044-bun-check-default-and-aot-profile.md), and `aot` became the default build profile in [ADR 0046](0046-bun-aot-default-delivery.md); amends [ADR 0016](0016-keep-bun-sql.md) (minimum Bun) and updates the numbers of
[ADR 0040](0040-ahead-of-time-profile-measured.md). **Date:** 2026-12-18.

## Context

Bun 1.5.0 was released on 2026-12-18. Fellow supported Bun 1.4.4 or newer and tested on 1.4.5. Supporting two lines
means every change is validated twice and nothing of 1.5 can be relied on. The framework is in alpha, its applications
are few and all controlled by their teams, so the cost of dropping 1.4 is one `bun upgrade`.

## Decision

1. **Fellow requires Bun 1.5.0 or newer.** `engines.bun` of the seven packages and of new applications is `>=1.5.0`;
   CI and the release workflow run on 1.5.0, with the canary job kept. `fellow upgrade` raises `engines.bun` of an
   application.
2. **An older Bun is refused, not tolerated.** Every CLI command but `doctor`, `help` and `version` stops with
   `FW-ENV-009` (exit 3), and a server prints the reason and exits with code 1 before it listens for long: a plugin
   that only threw would leave Nitro answering 500 to every request.

Unchanged in this release, and still open:

- The default build is `.output/` run by Bun. Ahead-of-time compilation (`bun compile`) is not the default and there is
  no `aot` profile; the measurements below say why it cannot be the default yet, and leave an opt-in profile possible.
- The type checker is the application's TypeScript 7.1 ([ADR 0042](0042-typescript-7-1-as-the-type-checker.md)).
  `bun check` of Bun 1.5.0 agrees with `tsc` 7.1.2 on the four probes that separated them on 1.4.5, so
  `FELLOW_TYPECHECKER=bun` is a safe choice today; making it the default again is a separate decision.

## Evidence

Fellow 1.0.0-alpha.46 on Bun `1.5.0+9749a871a`, linux-x64, PostgreSQL 19 in a local container.

**Nothing had to change to run.** 342 tests with the database and 286 without, none failing; the example application
(`check --tests` 22/22; default, compiled and static builds); server rendering of Vue and of React; `fellow dev` with a
page edited while it runs; a 16 s request cut after 12 s by default and answered with `server.idleTimeout: 60`;
`LISTEN/NOTIFY`; the cache contract and delivery between two connections on Redis 7.4, Valkey 9 and KiviDB 1.3. None of
the breaking changes of 1.5 reaches Fellow's code, the client build gives the same files twice in a row, and no issue
about Bun 1.5 was open in Nitro, srvx or h3 on the release day.

**Ahead-of-time compilation, measured on the stable release.** The example application, 32 connections from one client
on the same machine, medians of 5 rounds of 4 s with the order rotated. "List" is the authenticated listing of 20
documents.

| Variant | Startup | Memory after load | List | Executable |
|---|---|---|---|---|
| `bun .output/server/index.mjs` (the default) | 155 ms | 98 MB | 7,660 req/s | none |
| Executable with JIT (the compiled profile) | 148 ms | 97 MB | 7,758 req/s | 155 MB |
| Ahead-of-time executable | 116 ms | 60 MB | 7,324 req/s | 80 MB |
| The same, with `--trim` | 126 ms | 63 MB | 7,404 req/s | 65 MB |
| Ahead-of-time, code from strings blocked | 121 ms | 62 MB | 6,532 req/s | 80 MB |
| The same, with `--aot-harden=proof-checks,bounds-checks` | 124 ms | 63 MB | 4,450 req/s | 83 MB |

Every variant gave the same answers in 13 requests (errors 400 to 422, redirects, an Inertia visit), and a page rendered
on the server by Vue and by React is byte-identical in the ahead-of-time executable.

- Memory is the gain: 39% less after load. Startup is 25% shorter and the file is half the size. Throughput does not
  improve (4% lower, inside the 10% Bun itself calls noise): Nitro's output is JavaScript without types.
- Blocking code from strings costs 15% of throughput, because Zod's compiled validators use `new Function`.

**Why it is not the default.**

1. Bun documents it as experimental, and says a wrong optimization can read or write the wrong memory. The extra checks
   that guard against that cost 42% of throughput here.
2. It builds only for the platform it runs on: `--target` of the compiled profile would stop working.
3. The executable does not read `.env` (measured: `bun run` and the JIT executable do).
4. A package imported by a computed name is not in the executable: that is how Fellow loads the OpenTelemetry SDK.
5. The default is not an executable at all: `.output/` also serves the static preset.

## Consequences

- An application on Bun 1.4 must run `bun upgrade` before installing this release; the CLI and the server say so.
- By design in Bun 1.5.0 ([oven-sh/bun#51179](https://github.com/oven-sh/bun/issues/51179)): the PostgreSQL client
  follows the wire format and returns `Int32Array` / `Float32Array` for `integer[]` / `real[]` on binary/prepared runs
  (`Array.from()` converts them; `fellow db:query` normalizes automatically). Generators keep refusing integer lists,
  and `@vue/content-mapper` still does not run under Bun.
- Not measured: arm64, long runs, the ahead-of-time compiler's `--explain` and `--aot-order`.

## Conditions for reassessment

Bun removing the experimental label from `bun compile` (the compiled profile can then become ahead-of-time, with
`--trim`); `bun check` reading Vue files without Node.js.
