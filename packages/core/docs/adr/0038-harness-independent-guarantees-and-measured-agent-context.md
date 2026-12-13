# ADR 0038 — Harness-independent guarantees and measured agent context

**Status:** accepted. **Date:** 2026-12-13.

## Context

Fellow is operated by coding agents, but it does not choose their harness. Some harnesses (Claude Code, Antigravity)
run Fellow's `PreToolUse` and `Stop` hooks (ADR 0027); others give the model a shell and little else: no hooks, no
approval prompt, no sandbox. Recent results with such minimal harnesses report higher scores at lower cost with
frontier models, and the reverse with smaller ones. Two questions follow for Fellow:

1. Which of its guarantees still hold when no hook runs?
2. How much context does Fellow itself add before an agent starts working, and where does it go?

An audit (`packages/cli/tests/harness-independence.test.ts`) answered the first:

- **Hold:** destructive migrations need an approval bound to their content (`FW-APPROVAL-001`), task evidence lists
  required approvals, and `fellow approve` refuses a process without a terminal (`FW-APPROVAL-002`).
- **Held only by hooks:** denying `npm`/`node` commands; refusing writes to `.fellow/approvals.json`; refusing
  `fellow approve` run by the agent. Without the hook, an approval written into the file counts, and so does one an
  agent gives through a pseudo-terminal it opens itself (the TTY check cannot tell it from a person's terminal).
- **Harness-level by nature:** destructive SQL typed in a shell, `.env` edits and the `Stop` gate. A CLI cannot
  intercept commands it is not running.

## Decision

1. **Report what hook-only rules leave behind, inside commands that already run.** `fellow check` reports lockfiles
   of Node package managers (`FW-RUNTIME-001`, warning: it fails only with `--strict`, so existing applications keep
   passing). No new command or step is added to the agent's loop.
2. **Do not build a keyless "forgery-proof" approval.** An agent runs as the same OS user: it can write any file and
   recompute any digest, so any proof stored in the project is detection at best. A real boundary needs a secret the
   agent cannot reach (a passphrase-protected approver key). That adds a step to every approval and is not built now;
   it can come as an opt-in mode if a team needs it. Until then the documentation says plainly that approvals are an
   audit trail, and that agents without hooks belong in a container or VM, with `.fellow/approvals.json` reviewed in
   code review. The two known limits are pinned by tests, so a change that closes them must turn those tests around.
3. **Measure the context, do not enforce it.** `fellow agent:budget` estimates, per assistant, the tokens loaded in
   every session (instruction files with includes, untriggered rules, skill and subagent descriptions) and on demand,
   and measures the `fellow mcp` tool definitions with a real `tools/list`. It never fails; limits stay in
   `fellow agent:check`. It is a CLI command with `--json` and deliberately not an MCP tool: measuring the context must
   not grow it.

## Consequences

- The first measurement, in a new `saas` application with every assistant, puts the instruction files and agent
  layer at about 1K always-loaded tokens and the 20 MCP tool definitions at about 4.4K: the MCP server is most of the
  fixed context cost. The documentation now says that an agent with a shell loses nothing by calling the CLI with
  `--json`. Whether new applications should keep declaring `.mcp.json` by default is left to the real-agent benchmark
  (`benchmarks/agent`), run across harnesses and model tiers.
- Any later rule, skill or hook must earn its place in that benchmark; `fellow agent:budget` gives its cost.
- A first, small run of that benchmark (1.0.0-alpha.41; Claude Code headless, Sonnet and Haiku, the three tasks,
  `fellow mcp` on and off, one run per cell, results in `benchmarks/agent/results/*-mini-*.json`) qualifies the
  figure above. Claude Code defers MCP tool definitions, so declaring the server raised the starting context by
  about 250 tokens, not 4.4K; with the server available, agents called it once in six tasks and used the CLI for
  everything else. Success did not track the server (Sonnet 2/3 with it, 3/3 without; Haiku 2/3 with it, 1/3
  without), and with one run per cell those differences are noise. So `.mcp.json` stays in new applications for now:
  in Claude Code it costs little, and the 4.4K is the cost in clients that load every tool upfront. The decision is
  revisited with the full matrix (more runs, other harnesses and clients) before 1.0.

## Amendment: hooks are defense in depth (1.0.0-alpha.40, 1.0.0-alpha.41)

Probing the `PreToolUse` hook itself with the commands an agent would actually type showed that it also leaned on
the shell's goodwill: it matched commands only at the start of a line or after `;`, `&` or `|`, and checked
protected paths only for file tools. `echo '{}' > .fellow/approvals.json`, `sh -c 'npm install'`, `CI=1 npm install`,
`script -qc "fellow approve ..."`, `bun run fellow approve`, `TRUNCATE users` (no `TABLE`), `rm -fr .git`, and
`sed -i` on `.env` or an applied migration all passed.

Widening the regular expressions (1.0.0-alpha.40) closed those and opened others: a text-only command at the start
of a line excused the SQL after `&&`, and heredoc or quoted text (a commit message mentioning `npm install`) was
read as a command. Since 1.0.0-alpha.41 the hook reads the line with a small shell reader
(`packages/cli/src/agent/shell.ts`): it splits simple commands on `;`, `&&`, `||`, `|`, `&`, newlines and subshells,
respects quotes, keeps heredoc bodies and here-strings as input, reads substitutions and the scripts given to
`sh -c`, `bash -c`, `script -qc`, `su -c` and `eval`, and skips wrappers (`sudo`, `env`, `timeout`, `nice`, `X=1`).
Each rule then looks at the command a segment runs and at what it writes (redirection targets, `tee`, the
destination of `cp`/`mv`, files edited with `sed -i` or removed), not at what the line mentions; destructive SQL is
judged per pipeline, so `echo "DROP TABLE x" | psql` asks and a commit message does not. Reads, searches and commit
messages stay ungated, so the stricter rules add no prompts.

A guard that reads command text cannot see a script file, an encoded command, a glob or a variable, and chasing
those would turn the hook into a prompt machine. Those cases are pinned as known limits in
`packages/cli/tests/agent-layer.test.ts`, and the documentation says the hook is defense in depth, not a boundary,
whether or not it runs: the controls remain isolation for unattended agents and reviewing `.fellow/approvals.json`.

## Evidence

`packages/cli/tests/harness-independence.test.ts` (guarantees and known limits without hooks, `FW-RUNTIME-001`),
`packages/cli/tests/agent-layer.test.ts` (shell forms the hook catches, reads it leaves alone, known limits) and
`packages/cli/tests/agent-budget.test.ts` (load classification per assistant, `@` includes, live `tools/list`
measurement, `--json`/`--no-mcp`).
