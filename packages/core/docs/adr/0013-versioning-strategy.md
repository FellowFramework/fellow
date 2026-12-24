# ADR 0013 — Versioning strategy until launch

**Status:** accepted; what the beta promises and the entry criteria of the release candidate are in [ADR 0049](0049-beta-with-validations-to-do.md).
**Date:** 2026-12-03.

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
- The public launch is **1.0.0**, scheduled for **March 13, 2027 (`2027-03-13`)**. Until launch day there are only
  `1.0.0-alpha.N`, `1.0.0-beta.N` and `1.0.0-rc.N` pre-releases, with entry criteria defined in `fellow docs versioning`. The first is `1.0.0-alpha.1`.
- Compatibility ranges use the pre-release tag (`^1.0.0-alpha.0`), which accepts all subsequent pre-releases
  and the final 1.x. `FELLOW_RANGE` and the upgrade codemod follow this rule.
- Commits follow Conventional Commits, always in English. All `@fellowframework/*` packages always ship with the same
  version, set in their `package.json`. The `release` GitHub Actions workflow tags and releases each new version
  pushed to `main` after the type check and tests pass; nobody creates tags or releases by hand. npm publication
  (dist-tags `alpha`, `beta`, `rc`, under the `@fellowframework` scope since 1.0.0-alpha.2) is run with
  `bun run publish:npm`; see `fellow docs versioning`.

## Risks
- Promising stability at 1.0.0 without real users. Mitigation: long beta and rc phases, with early adopters.
- A version bump without its `CHANGELOG.md` section fails the release job instead of publishing empty notes.

## Conditions for reassessment
A prolonged delay of Nitro 3 or Bun (consider launching 1.0.0 on the latest release candidate, pinned);
major changes discovered during beta (go back to alpha).
