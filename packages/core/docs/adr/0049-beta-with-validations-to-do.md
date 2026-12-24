# ADR 0049: The beta starts with three validations still to do

**Status:** accepted; amends [ADR 0013](0013-versioning-strategy.md) and [ADR 0014](0014-agent-first-code-principles.md).
**Date:** 2026-12-24.

## Context

Nitro 3 became stable on 2026-12-23 (`3.0.26122300`), the last part of the foundation that was still a pre-release.
Two documents disagreed about what comes next. `fellow docs versioning` wanted four validations before the beta: a
measurement with real agents, a module built and published by an external developer, a security review and a pilot
deployment. The roadmap listed nearly the same items as the work of the beta. Only the pilot is done: applications have
run in production since the alpha releases.

## Decision

1. **The beta starts now.** The three validations left become the entry condition of the release candidate, and every
   page that states the stage says they have not been done.
2. **Frozen means that nothing that exists breaks.** The surfaces listed in `fellow docs versioning` keep their names,
   their meaning and their defaults. The exception is a security fix with no compatible form; it ships with a note in
   `fellow docs upgrading` and a codemod when one is possible.
3. **What is new is added and marked *Preview*** in its documentation and in the changelog. A preview may change until
   the release candidate, where it joins the contract or leaves the release.
4. **A new `fellow check` rule starts as a warning** and becomes an error only after its false alarms were counted on
   real applications. A rule about code that cannot work at all may start as an error.
5. **Nitro stays pinned to one exact version.** It is versioned by date, so a range says nothing about compatibility, and
   its Bun builder is still experimental. `fellow upgrade` moves an application to the pinned version and `fellow doctor`
   warns when another one is installed.
6. **The measurement ADR 0014 promised before the beta moves to before the release candidate.** A code rule that does
   not lower the cost of a change is relaxed or removed by then.
7. **The npm tags `latest` and `alpha` follow the newest pre-release until 1.0.0,** so whoever installs `@alpha` does not
   stay on the last alpha.

## Alternatives refused

- **Stay in alpha until every validation is done.** Alpha allows breaking changes, and the applications in production pay
  for each one. The freeze is what helps them, and it does not depend on anyone else.
- **Freeze features too.** 1.0 would ship without the checks and the operations it is meant to have, or the date would
  move.
- **Drop the validations.** They answer questions the project cannot answer about itself.

## Honest limits

The beta is a promise about contracts, not the opinion of an independent reviewer. An external author or a security
review may still find something that only a breaking change fixes.

## Conditions for reassessment

- A second breaking change for a reason other than security: go back to alpha, as ADR 0013 says.
- The validations cannot be done in time for the release candidate: the date of 1.0.0 moves only for a security problem or
  a failed measurement, and any other validation left out is named in the release notes of 1.0.0.
