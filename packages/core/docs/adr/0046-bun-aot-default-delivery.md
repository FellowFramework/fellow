# ADR 0046 — Bun ahead-of-time compilation is the default delivery profile

**Status:** accepted; amends [ADR 0044](0044-bun-check-default-and-aot-profile.md) (default build profile and Stack Advisor deploy target) and [ADR 0012](0012-compiled-profile.md). **Date:** 2026-12-20.

## Context

[ADR 0043](0043-bun-1-5-minimum.md) made Bun 1.5.0 the minimum runtime and [ADR 0044](0044-bun-check-default-and-aot-profile.md) added `fellow build --profile aot` as an opt-in profile. On the example application (Bun 1.5.0, linux-x64), the ahead-of-time executable delivered 39% lower memory after load (60 MB vs 98 MB), 25% faster startup (116 ms vs 155 ms), and roughly half the executable size of the JIT binary (80 MB vs 155 MB), with identical responses across API, errors, redirects, Inertia visits and Vue/React SSR pages.

The maintainer decided that software delivered with Fellow should use Bun ahead-of-time compilation (`bun build --compile --aot`) by default, while keeping the Bun server output and the JIT compiled profile explicitly available for cases where AoT does not fit.

## Decision

1. **`fellow build` defaults to `--profile aot`.** It builds the Nitro production output and compiles it to native machine code in `.output/aot/<name>` with `.output/aot/public/` next to it.
2. **`.env` loading stays enabled** (`--compile-autoload-dotenv`); `--trim` stays **off by default** (opt-in flag on `aot` and `compiled`, since `--trim` disables `bunfig.toml` loading and is experimental).
3. **Existing profiles stay available explicitly:**
   - `--profile production` emits `.output/` run by Bun (`bun .output/server/index.mjs`).
   - `--profile compiled` emits a JIT single executable in `.output/compiled/<name>` and supports `--target` cross-compilation.
   - `--preset static` continues to emit static HTML in `.output/public/` without compiling an executable.
   - Passing a non-`bun` Nitro `--preset` without an explicit `--profile` skips executable compilation and keeps `.output/`.
4. **The Stack Advisor defaults server apps to `aot-binary`** (keeping `bun-server` and `compiled-binary` valid options). New non-Astro application templates (`web`, `saas`, `module`, `api`, `react`) set `"start"` to `./.output/aot/<name>` and sync `scripts.build` / `scripts.start` when `--stack` explicitly picks `bun-server` or `compiled-binary`.
5. **The type checker decision in ADR 0044 is unchanged** (`bun check` remains the default).

## Honest limits and trade-offs

The limitations measured in ADR 0043 and ADR 0044 still apply and are documented in `deployment.md` and Stack Advisor notes:

- **Experimental in Bun 1.5.** Bun labels `--aot` experimental and warns that a compiler bug can misread or overwrite memory; `--aot-harden` costs ~42% throughput and blocking code generation from strings costs ~15% (Zod compiled validators use `new Function`). Neither flag is enabled by default.
- **Same-platform builds only.** `--target` is refused under `aot`. Build in CI or inside a container matching production's OS and architecture, or pass `--profile compiled --target <target>`.
- **Throughput is not faster than JIT.** On Nitro's untyped JS output, AoT measured ~4%–6% lower throughput than JIT (within Bun's stated 10% noise margin); the gains are memory, startup and binary size.
- **Optional OpenTelemetry SDK is not bundled.** Computed `import(name)` in `packages/core/src/otel.ts` cannot be resolved into a single executable. Verified in an AoT binary probe: `startTelemetry()` logs `telemetry.unavailable` and returns `{ started: false }` cleanly instead of crashing. Applications relying on `startTelemetry()` should build with `--profile production`.
- **`fellow work` and `fellow migrate` run separately.** Only the web server is compiled into `.output/aot/<name>`. Release images for apps with a database or worker still need `modules/`, `package.json` and `node_modules` (and the Bun runtime) to execute `bun fellow migrate` and `bun fellow work`.
- **Verified on linux-x64 (Bun 1.5.0, PostgreSQL 19.0):** full runtime parity across `production`, `compiled`, `aot`, `aot --trim` and a standalone AoT copy outside the repo (with `.env` autoload, `/__fellow/ready`, RLS tenant isolation, Inertia visits, hashed `immutable` assets, 404/401/422 handling, and `SIGTERM` shutdown with open SSE); Redis 7.4, Valkey 9 and KiviDB cache contracts (19/19 each); and a 20 s soak test on `.output/aot/records` against PostgreSQL 19 + Redis 7.4 (32 concurrent workers: 367,185 requests, 0 errors, 18,359 req/s, p50 0.57 ms, p95 6.42 ms, p99 7.86 ms, RSS 43.1 → 61.2 → 61.3 MB, `SIGTERM` exit `0` in 3 ms).
- **Not yet measured:** `arm64` (validation host is `x86_64`), multi-hour production soak tests, and `--aot-order` / `--explain`.

## Consequences

- Running `fellow build` produces `.output/aot/<name>` + `.output/aot/public/` by default, increasing clean build time by ~0.8 s over `.output/` alone.
- Scripts, CI workflows and Dockerfiles expecting `.output/server/index.mjs` run `bun .output/server/index.mjs` only after building with `fellow build --profile production` (though `.output/server/index.mjs` is still written during the AoT build step before compilation).
- `fellow build --target <target>` without `--profile` fails with a clear usage error directing the user to `--profile compiled`.

## Conditions for reassessment

Bun removing the experimental label from `--aot` or `--trim`; Bun adding cross-compilation to `--aot`; a Bun 1.5.x compiler regression affecting Nitro output, SQL, or SSR.
