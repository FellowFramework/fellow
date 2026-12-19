# ADR 0042 — TypeScript 7.1 as the type checker and as the source of types for agents

**Status:** accepted; the default type checker is `bun check` again since [ADR 0044](0044-bun-check-default-and-aot-profile.md), the rest stands; amends [ADR 0023](0023-react-inertia-native-typecheck-and-runtime-mcp.md) (default type checker) and
[ADR 0024](0024-ssr-hydration-multilingual-context-and-ops-dashboard.md) (content mappers). **Date:** 2026-12-17.

## Context

TypeScript 7.1 became stable on 2026-12-17 (7.1.2): the native compiler, with a programmatic API (`typescript/async`),
content mappers for `.vue` and `.astro`, and stricter checks. Fellow had three things to settle.

1. **New applications still depended on TypeScript `^5.9.0`**, used only as the fallback of `fellow check`. On the
   framework's 208 files, 5.9.3 takes 4.5 s and reports an error that does not exist; 7.1.2 takes 0.36 s.
2. **`fellow check` ran `bun check`**, Bun's port of the native compiler. It follows TypeScript with a delay. Four
   minimal projects, one per 7.1 feature, compared on Bun 1.4.5:

   | Feature | `tsc` 7.1.2 | `bun check` 1.4.5 |
   |---|---|---|
   | Stricter check of distributive type parameters | `TS2344` | accepts the code |
   | Import attributes on ambient modules | checks the import | syntax error |
   | `import source` | checks the import | syntax error |
   | `esnext` library (`Iterator.zip`) | known | `TS2339` |

   An application on TypeScript 7.1 could be green in `fellow check` and red in its editor. A Bun 1.5 canary of the same
   day agrees with 7.1.2 on the three probes tried.
3. **Agents read types by reading files.** The Context Engine parses with `Bun.Transpiler`, which has no types: what a
   route returns, or who calls a function, was a guess.

## Decision

1. **The application's own TypeScript checks it.** With TypeScript 7.1 or newer installed, `fellow check` runs that
   package's `tsc --noEmit` on Bun (resolved from the package, not from `.bin`). With an older TypeScript or none it
   runs `bun check`, never `tsc` 5. `FELLOW_TYPECHECKER=bun|tsc` overrides. New applications, the repository and the
   example depend on `^7.1.2`, and `fellow upgrade` raises an older range.
2. **Types for agents come from the compiler**, through `typescript/async`, loaded from the application (the CLI ships
   no compiler):
   - `fellow inspect <file>`: resolved types of the exports, the shapes a route accepts and returns (read from the
     route's phantom `__types`), what a schema produces, documentation and, with `--refs`, each use.
   - `fellow_types` in `fellow mcp` keeps one compiler process for the session. It also checks **proposed contents**,
     through a filesystem layer over the real project: nothing is written.
   - Without TypeScript 7.1 both answer `FW-ENV-008`.
3. **Content mappers run with Bun.** A mapper declares the program that runs it, and those that exist declare `node`.
   For the type checker alone, Fellow puts a `node` that is Bun first in `PATH` (a link in the application's
   `node_modules/.cache/fellow/bin`, not in a shared temporary directory). The Astro template declares
   `@astrojs/ts-content-mapper`; the Vue template declares none: under Bun 1.4.5, `@vue/content-mapper`
   (4.0.0-alpha.13) fails on every file with the error TypeScript's synchronous API gives there. With Node it found
   the errors planted in a page's script and template.

The synchronous API (`typescript/sync`) is not used: it reads a file descriptor from Node's internals and throws under
Bun 1.4.5.

## Measured

One machine (20 threads), Bun 1.4.5, TypeScript 7.1.2, single runs unless noted.

| Type check of the whole project | `tsc` 5.9.3 | `tsc` 7.1.2 | `bun check` |
|---|---|---|---|
| Framework (208 files) | 4.5 s | 0.36 s | 0.12 s |
| `examples/records` (640 files in the program) | not measured | 0.23 s | 0.09 s |

`fellow check` on `examples/records`: 414 ms with `tsc` 7.1.2, 290 ms with `bun check`, 205 ms with `--no-types`. The
default costs about 125 ms per run. More checker threads (`--checkers 8`, `16`) changed nothing.

`fellow_types` against `fellow_check`, same application, through an MCP client:

| Call | Time |
|---|---|
| `fellow_check` (a new process) | 413 ms |
| `fellow_types` check, first call | 281 ms |
| `fellow_types` check, whole project, later | 219 ms |
| `fellow_types` check, one file | 15 ms |
| `fellow_types` check of a proposed edit | 204 ms |
| `fellow_types` inspect | 27 ms |

The tool adds about 400 tokens to the MCP definitions (4.4K to 4.8K for 21 tools, `fellow agent:budget`).

Tested: the suite of the type service on Bun 1.4.4, 1.4.5 and a 1.5 canary; the five templates installed from npm and
checked with 7.1.2; the Astro template on a `PATH` with no Node.js, with an error planted in a page.

Not measured: applications of thousands of files, memory of the open compiler over a long session, Windows (where the
`node` link is not created), and `@vue/content-mapper` on Node in a real application beyond one page.

## Consequences

- Type checking is about 0.25 s slower than with `bun check`, and agrees with the editor. When Bun's checker is at the
  level of the installed TypeScript the two are interchangeable, and `FELLOW_TYPECHECKER=bun` is the faster one; the
  default follows the compiler the application declares, because a port can fall behind again.
- A whole-project check with the compiler open is not much faster than a new one (219 ms against 281 ms): files may
  have changed and nothing watches them, so every call takes a new snapshot that reads everything again. (Updating the
  old snapshot with `invalidateAll` kept deleted files in the project.) The gain is in one file, in proposals and in
  questions. Calls are answered one at a time.
- The open compiler held about 310 MB after 30 checks of `examples/records`, without growing.
- `.vue` files stay unchecked inside (`fellow docs vue` says so).
- An application on TypeScript 5 keeps working, without `inspect` and `fellow_types`; `fellow doctor` warns.
