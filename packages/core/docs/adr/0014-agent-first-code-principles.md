# ADR 0014 — Agent-first code principles

**Status:** accepted, with conditions for reassessment; the measurement below is now due before the release candidate
([ADR 0049](0049-beta-with-validations-to-do.md)). **Date:** 2026-12-03.

## Context
Fellow is AI-first: most changes to Fellow applications will be made by coding agents. The question was whether
classic methodologies (DRY, SOLID, KISS, YAGNI, Clean Code) should be adopted, and whether they reduce token usage
and make agents more efficient. Those methodologies were designed for people maintaining code for years. For an
agent, cost is dominated by correction cycles, the number of files read to understand one behaviour, and ambiguity.

## Alternatives considered
- **Adopt the classic methodologies as they are**: parts of them work against agents. Code-level DRY produces shared
  abstractions that force an agent to read many files for one behaviour; dependency inversion through containers
  and decorators hides where implementations come from; very small functions fragment logic.
- **No stated principles**: each application drifts into its own shape, and agents explore every variation.
- **Principles derived from agent costs, enforced where they can be checked**: chosen.

## Decision
- Publish `fellow docs principles`: one way to do each thing (KISS), locality of behaviour, explicitness, YAGNI
  through task scope, verifiability, searchable names and "why" comments. DRY applies to knowledge (contracts,
  manifests), not to code shape; SOLID's single responsibility applies to files, inversion to module boundaries.
- Enforce the checkable part in the Architecture Validator, in `packages/core/src/project/code-shape.ts`:
  FW-CODE-001 (files over 400 lines, warning), FW-CODE-002 (decorators, error), FW-CODE-003 (DI containers, error),
  FW-CODE-004 (barrels outside `public.ts`, warning), FW-CODE-005 (pass-through wrappers, warning), FW-CODE-006
  (services not reached by a test, directly or through a tested route, warning).
- Errors are reserved for constructs that hide behaviour; size and structure are warnings, so `fellow check
  --strict` can make them blocking where a team wants it.
- The generated `AGENTS.md` and the `fellow-review` skill point to the principles.

## Consequences
- Generated code and the example application already comply; the rules cost nothing for code written the Fellow way.
- Libraries that require decorators (some ORMs, NestJS-style frameworks) cannot be used inside modules.
- The rules are textual (regular expressions over source without comments), like the SQL rules: unusual formatting
  can escape them. They guide; tests and review remain the guarantee.

## Evidence
`packages/core/tests/validator.test.ts` covers every rule with a fixture (`fixtures/shape`), including the
exceptions: `public.ts` may re-export, comments are not decorators, a function that adds behaviour is not a
pass-through, services reached only through other services count as reached.

## Conditions for reassessment
Real-agent runs of the benchmark, with and without the rules, measuring tokens, tool calls and correction cycles.
If a rule does not reduce cost or increases correction cycles, it is relaxed or removed before 1.0.0-rc (it was
1.0.0-beta until [ADR 0049](0049-beta-with-validations-to-do.md): the beta started without this measurement).

**A first measurement (2026-12-25) does not decide it.** Three tasks, five rounds with the rules and five without: 13 of 15
tasks passed with them and 15 of 15 without, with about the same tool calls, time and tokens. No rule spoke in any of those runs,
and the code written without them breaks none, so the tasks were too small to tell. The rules stay as they are, and the
condition stays open: tasks large enough for a rule to speak, before the release candidate. Numbers and method are in
`benchmarks/agent/README.md`, in the repository.
