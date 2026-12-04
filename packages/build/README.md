# @fellowframework/build

Build and dev pipeline of [Fellow Framework](https://fellow.run) on Bun and Nitro 3: Vue single-file components
compiled with `Bun.build`, client bundles and state-preserving HMR in one Bun process. No Vite, no Node.js.

You rarely import it: the CLI drives it.

| Command | Output |
|---|---|
| `fellow dev` | Nitro dev server and the module server on Bun, with HMR that keeps component state |
| `fellow build` | `.output/` (Nitro server and `public/`), run with `bun .output/server/index.mjs` |
| `fellow build --profile compiled` | A single executable, for hosts without Bun |
| `fellow build --preset static` | One HTML file per public page, for a static host |

## FAQ

### Why not Vite?
To keep the whole toolchain on Bun: `Bun.build` compiles the client and Nitro 3 the server, in one process,
without a Node.js step ([ADR 0017](https://fellow.run/docs/adr/0017-bun-nitro-without-vite)).

### Does it render Vue on the server?
Not yet. Pages render in the browser; pages that must be readable without JavaScript declare a server-rendered
`document` and can be exported with `fellow build --preset static`.

### Where is it documented?
Profiles and environment: https://fellow.run/docs/deployment

## Version and source

Pre-release (`1.0.0-alpha.N`): APIs may change before 1.0.0. All `@fellowframework/*` packages share one version,
listed in the [CHANGELOG](https://github.com/FellowFramework/fellow/blob/main/CHANGELOG.md). Source:
[packages/build](https://github.com/FellowFramework/fellow/tree/main/packages/build). Issues:
https://github.com/FellowFramework/fellow/issues. MIT.
