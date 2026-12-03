# ADR 0013 — Versioning strategy until launch

**Status:** accepted. **Date:** 2026-12-03.

## Context
Nothing has been validated outside the project's own tests yet, and the public launch depends on stable releases of
Nitro 3 and the next Bun. A 0.x number signals permanent instability; launching at 0.x contradicts the promise of
stable contracts for agents (diagnostic ids, JSON output, MCP tools).

## Alternatives considered
- **Launch on 0.x**: signals permanent instability; every minor may break.
- **Launch as 0.1.0** with release-please (`bump-minor-pre-major`): more cautious, but postpones the stability promise
  until after launch.
- **Launch as 1.0.0, preceded by pre-releases**: the alpha/beta/rc labels communicate the actual state; the stability
  promise applies from launch onward.

## Decision
- The public launch is **1.0.0**. Until then there are only `1.0.0-alpha.N`, `1.0.0-beta.N` and
  `1.0.0-rc.N` pre-releases, with entry criteria defined in `fellow docs versioning`. The first is `1.0.0-alpha.1`.
- Compatibility ranges use the pre-release tag (`^1.0.0-alpha.0`), which accepts all subsequent pre-releases
  and the final 1.x. `FELLOW_RANGE` and the upgrade codemod follow this rule.
- Commits follow Conventional Commits, always in English. semantic-release computes the versions: `main` publishes
  stable releases; `alpha`, `beta` and `rc` publish pre-releases to the npm dist-tags of the same name. All `@fellow/*` packages
  always ship with the same version.

## Risks
- Promising stability at 1.0.0 without real users. Mitigation: long beta and rc phases, with early adopters.
- semantic-release only runs with a remote repository and CI; until then tags are created manually.

## Conditions for reassessment
A prolonged delay of Nitro 3 or Bun (consider launching 1.0.0 on the latest release candidate, pinned);
major changes discovered during beta (go back to alpha).
