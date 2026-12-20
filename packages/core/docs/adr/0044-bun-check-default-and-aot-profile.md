# ADR 0044 — `bun check` is the type checker again; ahead-of-time compilation is an opt-in profile

**Status:** accepted; default build profile and Stack Advisor deploy target superseded by [ADR 0046](0046-bun-aot-default-delivery.md) (which makes `aot` the default); amends [ADR 0042](0042-typescript-7-1-as-the-type-checker.md) (default type checker),
[ADR 0012](0012-compiled-profile.md) and [ADR 0040](0040-ahead-of-time-profile-measured.md) (profiles), and closes the
points [ADR 0043](0043-bun-1-5-minimum.md) left open. **Date:** 2026-12-18.

## Context

With Bun 1.5 as the minimum, two reasons behind earlier decisions are gone:

- ADR 0042 moved `fellow check` to the application's `tsc` because `bun check` of Bun 1.4.5 disagreed with TypeScript
  7.1 and could not read content mappers. On Bun 1.5.0 it does both.
- ADR 0040 and ADR 0043 measured ahead-of-time compilation and kept it out. The measurements show a real gain in
  memory; what they rule out is making it the default.

The rule the maintainer set: Fellow uses the best the current Bun and TypeScript offer.

## Decision

1. **`fellow check` runs `bun check`.** With `contentMappers` in `tsconfig.json` it passes `--runExternalCode`, with Bun
   standing in for the `node` the mappers ask for, as before. `FELLOW_TYPECHECKER=tsc` runs the application's `tsc`
   instead, only when it is TypeScript 7.1 or newer. The repository's own `typecheck` script is `bun check` too.
2. **TypeScript 7.1 stays a dependency of the application.** `fellow inspect` and `fellow_types` ask its compiler
   (`typescript/async`); that part of ADR 0042 is unchanged.
3. **`fellow build --profile aot`** (experimental) compiles the production output to machine code with
   `bun build --compile --aot`, into `.output/aot/<name>` with `public/` next to it. Defaults: nothing but `--aot`, and
   `.env` is still read (`--compile-autoload-dotenv`; Bun turns it off under `--aot`). `--target` is refused: that
   compiler builds only for the platform it runs on.
4. **`--trim`** (experimental) is an option of both executable profiles, off by default. It removes the Bun and Node.js
   APIs the application never calls.
5. **The default build does not change:** `.output/` run by Bun.

## Evidence

Bun 1.5.0, TypeScript 7.1.2, linux-x64.

**Type checkers agree.** A probe file whose planted mistakes give 12 errors of different kinds (missing module, wrong assignments and
arguments, `readonly`, `private`, `unknown`, generics, `Iterator.zip`, `using`, a `switch` that does not return,
`satisfies`) was put in seven projects: the four application templates, an Astro site with its content mapper, the
example application and this repository. Both checkers reported the same errors at the same positions in all seven.
An error planted in the frontmatter of an `.astro` page is found by `bun check` through the mapper, also when run from
another directory and when given a list of files.

| Median of 7 runs | `bun check` | `tsc` 7.1.2 on Bun |
|---|---|---|
| `fellow check`, example application | 329 ms | 439 ms |
| `fellow check`, Astro site with a content mapper | 176 ms | 253 ms |
| This repository (209 files), type check alone | 154 ms | 414 ms |

`bun check --incremental` was tried once and not adopted: on a project this size it was slower than a full check.

**Executables.** The example application; every variant gave the same answers as the default build in 8 requests
(pages, errors, a static asset), and a page rendered on the server by Vue and by React is byte-identical in each.

| Profile | Executable | Startup | Memory after load | List |
|---|---|---|---|---|
| `compiled` | 155 MB | 148 ms | 97 MB | 7,758 req/s |
| `compiled --trim` | 86 MB | as `compiled`, measured once | as `compiled`, measured once | not measured |
| `aot` | 80 MB | 116 ms | 60 MB | 7,324 req/s |
| `aot --trim` | 65 MB | 126 ms | 63 MB | 7,404 req/s |

Sizes, answers, server rendering and `.env` were checked on executables built by `fellow build`. Startup, memory and
throughput of the two `aot` rows come from executables built by hand the same day with `bun compile`, before the
profile existed.

The first shape of the profile failed and was fixed before release: the line that anchors Nitro's asset paths used
`require`, which an ahead-of-time executable does not have at the top of a module.

## Consequences

- An application whose `tsconfig.json` relied on something only `tsc` reports sets `FELLOW_TYPECHECKER=tsc`.
- `@vue/content-mapper` still does not run under Bun, with either checker: the inside of `.vue` files is not checked.
- Limits of the `aot` profile, which is why it is not the default: Bun calls it experimental; one platform per build;
  a package imported by a computed name (how Fellow loads the OpenTelemetry SDK) is not in the executable, as in the
  compiled profile; blocking code from strings and the hardening checks cost throughput
  ([ADR 0043](0043-bun-1-5-minimum.md)) and are not turned on.
- `--trim` turns off `bunfig.toml` loading in the executable. It was not measured under load.
- Not measured: arm64, long runs, OpenTelemetry in an ahead-of-time executable.

## Conditions for reassessment

Bun removing the experimental label from `--aot` or `--trim`; `bun check` and `tsc` disagreeing again on a release.
