# ADR 0025 — Zero-install strategy for semantic search and embeddings

**Status:** proposed (deferred — documented for planning, not yet implemented). **Date:** 2026-12-05.

## Context

`FELLOW_MANIFEST.notYet` still lists `"Semantic search with embeddings"`. Today Fellow provides:

- **In the CLI / MCP (`fellow context --pack`):** deterministic multilingual BM25 across 11 languages (`en`, `zh`, `de`,
  `ja`, `hi`, `fr`, `ru`, `it`, `pt`, `ko`, `es`) plus 1-hop AST symbol and local-import expansion via
  `Bun.Transpiler.scan()` (ADR 0024).
- **In the browser (`@fellowframework/ask` / `<fellow-ask>`):** typo-tolerant Unicode section search across the same
  11 languages, paired with Chrome's built-in on-device AI APIs (`LanguageModel`, `Translator`, `Summarizer`,
  `LanguageDetector`) via `capabilities()`.

Traditional local semantic search stacks ask developers to install a separate model runner (such as Ollama or an ONNX
runtime) and download multi-gigabyte model weights onto their workstation. That clashes with Fellow's core rule of
minimal setup, one runtime (Bun), zero bloat and no required AI provider.

Platform capabilities as of December 2026:

- **Chrome Built-in AI (Desktop stable):** `LanguageModel` (Gemini Nano), `Summarizer`, `Translator`,
  `LanguageDetector`, `Writer`, `Rewriter` and `Proofreader` ship natively in desktop Chrome with zero app-level model
  downloads.
- **Chrome Built-in Embedding API (`Blink>AI>Embedder` / W3C WebML):** proposed to expose a shared on-device browser
  embedding model across origins (eliminating per-app model downloads), still in incubation and not yet in stable
  Chrome.
- **Operating system native APIs:** macOS ships `NLContextualEmbedding` (Apple Natural Language Framework on Apple
  Neural Engine / Metal) with zero extra installs; Windows 11 is evolving Windows Copilot Runtime / Windows ML; Linux
  has no standard OS-bundled embedding model.
- **MCP Sampling:** marked deprecated in the MCP `2026-07-28` specification update, so relying on MCP clients to supply
  completions or embeddings back to an MCP server is not a viable direction.

## Decision (Planned)

Do **not** bundle an ML runtime, download model weights automatically, or require users to install external local model
servers to get better retrieval. When Fellow adds semantic retrieval, it will follow a **zero-install-first** strategy
split cleanly between the browser and the CLI:

1. **CLI & MCP (`fellow context`): deepen structural contract-graph retrieval before any ML model.**
   - In a Fellow codebase, modules, routes, pages, permissions, roles, entities, tables, migrations, events, jobs,
     workflows and tests are already explicit contracts.
   - Before introducing embeddings, expand the deterministic graph (0 MB installed, `< 10 ms`, identical on Linux,
     macOS and Windows) to traverse contract relationships in addition to 1-hop file imports:
     - `permission ↔ role ↔ route / page ↔ test`
     - `table ↔ migration ↔ entity ↔ service ↔ RLS policy`
     - `published event ↔ durable consumer ↔ job ↔ workflow`
2. **Browser (`@fellowframework/ask`): use what the browser already ships.**
   - **With stable Chrome Built-in AI (`LanguageModel`):** optionally use on-device structured JSON output
     (`responseConstraint`) for query expansion or candidate reranking when lexical hits are sparse — zero extra bytes
     downloaded and zero server calls.
   - **When Chrome's Embedding API (`Blink>AI>Embedder`) reaches origin trial / stable:** expose it through
     `capabilities()` and combine lexical + vector rankings via Reciprocal Rank Fusion (RRF) automatically on devices
     that ship it, degrading gracefully to lexical search everywhere else.
3. **Optional embeddings for `fellow context` (strictly zero-bloat and opt-in):**
   - Only activate when the host OS already ships a native embedder (for example `NLContextualEmbedding` on macOS, if
     proven worthwhile) or when the user explicitly points an environment variable at an existing OpenAI-compatible
     embeddings endpoint over Bun's native `fetch()` — never installing runtimes or pulling weights by default.
   - Store any optional local vector cache in an ignored `bun:sqlite` file keyed by `(model, dimensions, content_sha)`
     and merge rankings with BM25 via RRF, always falling back transparently to lexical + structural search when
     unavailable.
4. **Evidence gate before removing from `notYet`:**
   - Measure real-agent tasks in `benchmarks/agent` (tool calls, context tokens, correction cycles and acceptance pass
     rate) comparing lexical + structural graph against hybrid embeddings. Only promote features that prove measurable
     gains without degrading latency or setup simplicity.

## Consequences

- No implementation work starts now; `"Semantic search with embeddings"` remains honestly listed in
  `FELLOW_MANIFEST.notYet`.
- Users never face surprise multi-gigabyte model downloads or extra local daemons.
- Future work in `@fellowframework/ask` stays aligned with Chrome Built-in AI and W3C WebML standards, while
  `fellow context` leverages Fellow's unique advantage: machine-readable contracts and AST structure.
