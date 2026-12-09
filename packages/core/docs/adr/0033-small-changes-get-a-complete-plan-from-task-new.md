# ADR 0033 — Small changes get a complete plan from `task:new`; plans are judged against the start of the task

**Status:** accepted.

## Context

- Every task needed a hand-written `plan.json` before `task:check` passed: requirements, scope, acceptance criteria
  and the tests that prove them. For a one-line fix inside one module (a label, a validation rule) that is most of
  the work, and an application that ran 34 tasks found the plan and the evidence heavy for small changes.
- `task:check` compared the plan with the project as it is now. Run after the generators that carry the plan out,
  it reported what the task had just added as "already exists" (FW-TASK-005), and a removal already done as planned
  for something that does not exist.
- `verifiedBy` accepted any text. A script run by hand (`qa/check.mjs`) passed `task:check` and then counted as not
  proven in the Evidence Report, without saying why.
- Each `baseline.json` held the JSON of every contract, about 100 KB per task, committed with the task; an agent that
  read the task folder spent its context on it.

## Decision

- **`fellow task:new "<request>" --module <id> --test "<test>"`** (both repeatable, both required together) writes a
  complete plan: the request is requirement R1 and acceptance criterion A1, the tests verify A1 and the modules are
  the scope, as `modify` items. `task:check` passes at once; the next step is the change and `task:evidence`.
  Unknown modules and test files that `fellow test` does not run are refused before anything is written. The MCP
  tool `fellow_task_new` takes `tests` and `modules`.
- **The evidence does not get lighter.** The same diff, contract changes, migrations, architecture, types, tests,
  approvals and "not verified" list; `complete` still requires the named tests to pass, and changes outside the named
  modules are still reported as out of scope.
- **Plans are judged against the baseline.** An `add` is warned about only if the element existed at `task:new`; a
  `modify` or `remove` is an error only if it did not. Contract kinds are looked up by id in the baseline; migrations,
  services, components and configuration by their files, with no report when a file changed and the baseline cannot
  tell.
- **FW-TASK-007** warns when `verifiedBy` names an existing file that `fellow test` does not run; the Evidence Report
  repeats the reason in "Not verified". Only files on disk count, since test names contain dots and slashes too.
- **The baseline keeps a digest per contract** instead of its JSON (change detection only compares values), about
  20 KB for a project of 300 files, and a `$note` saying it is machine data. Baselines written before are read as
  they are: their values are digested when compared.

## Consequences

- A small change is planned in one command and still ends in an Evidence Report built from facts. What a quick plan
  does not record is the reasoning a full plan holds: separate requirements, ambiguities and their answers, risks
  and steps. Use a full plan when the request is ambiguous, spans modules' contracts or needs approvals.
- `task:check` gives the same answer before and after the change is made.
- An older CLI reading a baseline written by 1.0.0-alpha.30 or later compares digests with JSON and reports every
  contract as changed; upgrade the CLI before building evidence for such tasks.
