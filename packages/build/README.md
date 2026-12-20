# @fellowframework/build

> **Save the date — Fellow Framework 1.0.0 Stable launches on March 13, 2027!**
> The countdown is officially on. Jump into the pre-release today, build alongside your AI agents, and help shape the final 1.0.0 contracts — see the [Roadmap](https://github.com/FellowFramework/fellow/blob/main/ROADMAP.md).

Build and dev pipeline of [Fellow Framework](https://fellow.run) on Bun and Nitro 3: Vue 3 single-file components
and React 19 `.tsx` pages compiled with `Bun.build`, opt-in SSR bundling with client hydration (`ssr: true`),
state-preserving HMR and live dev runtime telemetry (`fellow dev:status`), all in one Bun process. No Vite, no Node.js.

You rarely import it: the CLI drives it.

| Command | Output |
|---|---|
| `fellow dev` | Nitro dev server and the module server on Bun, with HMR that keeps component state and live error telemetry (`fellow dev:status`) |
| `fellow build` | `.output/aot/<name>` native Bun AoT executable + `.output/aot/public/` (default, experimental in Bun 1.5; [ADR 0046](https://fellow.run/docs/adr/0046-bun-aot-default-delivery)) |
| `fellow build --profile production` | `.output/` (Nitro server — including Vue 3 / React 19 SSR renderer when `ssr: true` — and `public/`), run with `bun .output/server/index.mjs` |
| `fellow build --profile compiled` | A single JIT executable (`.output/compiled/<name>`), supporting `--target` cross-compilation |
| `fellow build --preset static` | One HTML file per public page, for a static host |

## FAQ

### Why not Vite?
To keep the whole toolchain on Bun: `Bun.build` compiles the client and Nitro 3 the server, in one process,
without a Node.js step ([ADR 0017](https://fellow.run/docs/adr/0017-bun-nitro-without-vite)).

### Does it render Vue and React on the server?
Yes. When `ssr: true` is set in `app.ts` (or a custom `src/ssr.ts` / `src/ssr.tsx` renderer is exported),
`@fellowframework/build` bundles Vue 3 (`@vue/compiler-sfc` with `ssr: true`) and React 19 `.tsx` components directly
into the Nitro 3 Bun server for first-visit SSR with client hydration (`createSSRApp` / `hydrateRoot`), with zero Vite
and zero Node.js ([ADR 0024](https://fellow.run/docs/adr/0024-ssr-hydration-multilingual-context-and-ops-dashboard)).
Pages that want lightweight static HTML without hydration can still declare `document` and export with
`fellow build --preset static`.

### Where is it documented?
Profiles and environment: https://fellow.run/docs/deployment

## Version and source

**Fellow Framework 1.0.0 Stable launches on March 13, 2027!** Currently in pre-release (`1.0.0-alpha.N`) on the road
through beta and release candidates — APIs may still evolve before 1.0.0. All `@fellowframework/*` packages share one
version, tracked in the [Roadmap](https://github.com/FellowFramework/fellow/blob/main/ROADMAP.md) and
[CHANGELOG](https://github.com/FellowFramework/fellow/blob/main/CHANGELOG.md). Source:
[packages/build](https://github.com/FellowFramework/fellow/tree/main/packages/build). Issues:
https://github.com/FellowFramework/fellow/issues. MIT.
