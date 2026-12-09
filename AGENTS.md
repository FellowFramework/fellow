# Fellow Framework — guide for coding agents working on the framework itself

- Runtime: Bun only (`bun install`, `bun run`, `bunx`); there is no Node.js step.
- Verify every change with `bun run typecheck` and `bun test packages`. Database tests need `DATABASE_URL` in `.env` (non-superuser role); without it they are skipped, so say so in your report.
- After changing generators or the app template, regenerate and verify the reference app:
  `cd examples/records && bun fellow check --tests && bun fellow build`.
- `packages/core/src/index.ts` is bundled into application servers: it must not import `./project` (build-time tooling using `Bun.Transpiler` and the filesystem).
- Diagnostic ids (`FW-*`) and CLI exit codes are public API. Do not renumber; add to `packages/core/docs/diagnostics.md` when adding one.
- Docs in `packages/core/docs` ship with the package and are read by `fellow docs` / `fellow context`. Update them with the code.
- Record relevant decisions as ADRs in `packages/core/docs/adr` (shipped with the package).
- After changing the agent workflow (tasks, evidence, generators, skills), run the reference benchmark: `DATABASE_URL=... bun benchmarks/agent/run.ts --reference`.
- Commits must never carry AI authorship, `Co-Authored-By`, `Claude-Session`, or similar assistant attribution trailers; enable local git hooks with `git config core.hooksPath .githooks`.
