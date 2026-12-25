# Agent benchmark

Measures how reliably an agent completes engineering tasks in a Fellow application (plan, sections 18.1–18.3).

Each task starts from the same base application (`tasks/base.json`), is solved by a solver and is judged by:

- **hidden acceptance tests** (`tasks/<id>/acceptance.ts`), copied in only after the solver finishes;
- the **Architecture Validator** and the **type checker**;
- the **scope** of the change (`allowedPaths`);
- the solver's own tests and its **Evidence Report**, when it produced one.

Metrics come from `.fellow/logs/cli.jsonl`: tool calls, correction cycles (failed `check`/`test` runs), first-pass test
success. Agents may write token usage to `.fellow/bench-usage.json`.

```bash
# Validate the tasks and the framework workflow with the reference solutions
DATABASE_URL=postgres://... bun benchmarks/agent/run.ts --reference

# Run a real agent: {prompt} is the prompt file, {dir} the application directory
DATABASE_URL=postgres://... bun benchmarks/agent/run.ts --agent 'claude -p "$(cat {prompt})" --permission-mode acceptEdits'
```

To compare agent configurations without the framework repository leaking into the agent's context, put the
applications outside it with `--out` (Claude Code loads every `CLAUDE.md` above its working directory) and keep the
agent's own MCP servers, plugins and user settings out of the run. With Claude Code, for example, comparing the
`fellow mcp` server on and off, writing usage where the runner picks it up:

```bash
bun benchmarks/agent/run.ts --out /tmp/fellow-bench --label sonnet-mcp-on --agent 'claude -p "$(cat {prompt})" \
  --model sonnet --setting-sources project,local --strict-mcp-config --mcp-config .mcp.json \
  --permission-mode bypassPermissions --output-format json > .fellow/claude.json; \
  jq "{turns: .num_turns, cost_usd: .total_cost_usd, usage: .usage}" .fellow/claude.json > .fellow/bench-usage.json'
```

Drop `--mcp-config .mcp.json` (keeping `--strict-mcp-config`) for the run without MCP.

`DATABASE_URL` must use a role without SUPERUSER/BYPASSRLS that can create schemas: each task runs in its own schema,
dropped at the end (`--keep` keeps the schema and the application for inspection). Results go to `results/`.

A task is successful when every acceptance test passes and there are no architecture or type errors.
The reference solutions are the baseline: they show the tasks are solvable with the framework's workflow, and their
metrics (tool calls, zero correction cycles) are the floor agents are compared against.

## With and without the code rules (2026-12-25)

The measurement [ADR 0014](../../packages/core/docs/adr/0014-agent-first-code-principles.md) asked for, in a small form:
Claude Code with Sonnet 5.6, the three tasks, five rounds of each side (`results/2026-12-25T13-*-sonnet-rules-*.json`). The
side without the rules is a copy of the framework where the `FW-CODE` rules say nothing, `fellow docs principles` does not
exist and the review skill does not point to it.

| | With the rules | Without |
|---|---|---|
| Tasks that passed | 13 of 15 | 15 of 15 |
| Type and architecture errors at the end | 0 | 0 |
| Tool calls per task, median | 14 | 13 |
| Correction cycles, all tasks | 8 | 11 |
| Time per task, median | 41 s | 39 s |
| Tokens written per task, median | 5,203 | 4,760 |

**It says nothing about the rules, for or against them.** They never spoke. No transcript we kept (27 of 30) has an `FW-CODE`
diagnostic or a reading of the principles, and the code written without the rules breaks none of them. Tasks of this size
leave no room for a file that is too long or a layer too many, so the two sides ran under the same conditions, and the
difference is chance.

**What it did find is a defect of the framework.** The two failures are the same: `fellow make:route` wrote
`body: z.object({})` for a `POST` with no field yet, the agent left it there, and a caller that sends no body got 422. Eight
of the ten runs of that task noticed and made it optional. The generator now writes it optional.

Before the release candidate, this needs tasks large enough for the rules to matter.
