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

`DATABASE_URL` must use a role without SUPERUSER/BYPASSRLS that can create schemas: each task runs in its own schema,
dropped at the end (`--keep` keeps the schema and the application for inspection). Results go to `results/`.

A task is successful when every acceptance test passes and there are no architecture or type errors.
The reference solutions are the baseline: they show the tasks are solvable with the framework's workflow, and their
metrics (tool calls, zero correction cycles) are the floor agents are compared against.
