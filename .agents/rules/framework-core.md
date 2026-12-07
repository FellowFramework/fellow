---
trigger: always_on
description: "Core invariants for developing Fellow Framework itself."
---

# Fellow Framework Core Rules

- Runtime is **Bun only** (`bun install`, `bun run`, `bunx`, `bun test`). Never introduce Node.js steps or Vite.
- `packages/core/src/index.ts` is bundled into application servers: never import `./project` (build-time tooling using `Bun.Transpiler` and filesystem APIs).
- Diagnostic IDs (`FW-*`) and CLI exit codes are public API: never renumber them; always register new ones in `packages/core/docs/diagnostics.md`.
- Keep `packages/core/manifest.json` (`FELLOW_MANIFEST`) synchronized with packages, MCP tools, requirements, and Architecture Validator rule counts.
- Verify changes with `bun run typecheck`, `bun packages/cli/src/bin.ts docs:check --framework`, `bun packages/cli/src/bin.ts agent:check --strict`, and `bun test packages`.
- After changing generators or templates, verify the reference app (`cd examples/records && bun fellow check --tests && bun fellow build`).
- Never commit secrets, personal names, or internal infrastructure/server names in this public repository.
