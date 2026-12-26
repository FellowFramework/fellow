# Versioning and compatibility

## The framework

`@fellowframework/core`, `@fellowframework/vue`, `@fellowframework/react`, `@fellowframework/build`,
`@fellowframework/cli`, `@fellowframework/astro` and `@fellowframework/ask` are released together with the same version
and follow semantic versioning. From 1.0.0 on only major releases break and a patch never changes behaviour except to fix a bug. Every breaking change is listed in `fellow docs upgrading` and in `fellow upgrade:check`, together with
its automatic codemod when one is possible. Deprecated APIs keep working for at least one minor release and are
reported by `fellow check` before they are removed.

## Road to 1.0 — Launching March 13, 2027

**Fellow Framework 1.0.0 Stable launches on March 13, 2027 (`2027-03-13`).** Until then Fellow ships as pre-releases of
1.0.0, in three channels:

| Channel | Version | Entry criteria | What may change |
|---|---|---|---|
| alpha | `1.0.0-alpha.N` | Ended with `1.0.0-alpha.60` | Anything, including breaking changes (with `fellow upgrade` codemods) |
| **beta** | `1.0.0-beta.N` | **Active now.** Nitro 3 and Bun 1.5 are stable and pinned, and applications run in production | Fixes and additions. Nothing in the public contract below breaks |
| rc | `1.0.0-rc.N` | Three validations, **none complete yet**: a measurement with real agents (it has a first round, with tasks too small to decide), a module built and published by an external developer, a security review | Fixes only |
| **stable** | **`1.0.0`** | **March 13, 2027** — zero blocking issues during the rc period | **Semantic versioning, strictly** |

What the beta promises ([ADR 0049](adr/0049-beta-with-validations-to-do.md)):

- **Nothing that exists breaks.** The surfaces in the table below keep their names, meaning and defaults. The one
  exception is a security fix with no compatible form, which ships with a note in `fellow docs upgrading`. The minimum
  version of PostgreSQL went up to 19 once, in `1.0.0-beta.16` ([ADR 0063](adr/0063-postgresql-19-and-newer.md)).
- **What is new is marked *Preview*** in the documentation and in the changelog. A preview may still change; at the
  release candidate it joins the contract or leaves the release.
- **New `fellow check` rules start as warnings,** except a rule about code that cannot work at all. `fellow check --strict`
  turns warnings into failures, so with it a new version may report something it did not report before.

Applications and modules declare `fellow: ^1.0.0-beta.0`; the `^1.0.0-alpha.0` of older ones accepts the beta, the release
candidate and 1.x, and needs no change. A caret range without a pre-release tag (`^1.0.0`) does not accept pre-releases.

## Releases and commits

Commits follow [Conventional Commits](https://www.conventionalcommits.org), in English: `feat:` is a minor change,
`fix:` a patch, `feat!:` or a `BREAKING CHANGE:` footer a major change (during pre-releases they only advance the
pre-release number). All `@fellowframework/*` packages share one version, set in their `package.json`. Tags and GitHub
releases are never made by hand: on every push to `main`, the `release` workflow (`.github/workflows/release.yml`)
runs the type check and the tests on the pinned Bun and, when `v<version>` does not exist yet, creates the tag and
the release with the notes of that version from `CHANGELOG.md` (a pre-release when the version has a label such as
`-beta.1`). To release, bump the version in every package (and `FELLOW_VERSION` in `packages/core/src/version.ts`) and add its
`CHANGELOG.md` section in the same commit.

The packages are on npm under the `@fellowframework` scope. `bun run publish:npm` publishes them in
dependency order with `bun publish`, which replaces `workspace:*` with the released version (`npm publish` does
not). Each pre-release goes to its channel dist-tag (`alpha`, `beta`, `rc`, from `publishConfig.tag`). Until 1.0.0,
`latest` and the tags of the earlier channels also point at the newest pre-release: `bunx @fellowframework/cli@latest new` works,
and whoever installs `@alpha` does not stay on the last alpha. The documentation at
https://fellow.run/docs is built from the `docs/` directory of the published `@fellowframework/core`
(`fellow docs astro`).

## What is part of the public contract

| Surface | Stability rule |
|---|---|
| Exports of `@fellowframework/core`, `@fellowframework/core/*` subpaths and all `@fellowframework/*` packages | Semver; internal files are not public |
| CLI command names, options and exit codes | Semver; new options are additive |
| JSON output (`--json`) of every command | Fields are only added in minors; removing or renaming one is breaking |
| Diagnostic ids (`FW-…`) | Never reused for another meaning; retired ids stay documented |
| MCP tool names and their input schemas | Same rule as CLI commands |
| Module manifest (`defineModule`) | Fields are additive; `fellow module:schema` publishes the JSON Schema |
| Package format (`fellow-package.json`, format 1) | A new format gets a new number; older formats stay installable |
| Registry index and `fellow.lock.json` (format 1) | Same rule |
| Core migrations | Immutable once released; changes ship as new migrations |
| Skills (`fellow: ^x.y.z` front matter) | Follow the framework version; `fellow upgrade` refreshes installed copies |

## Modules

A module version is measured on its contracts: routes, pages, events, permissions and schemas.

- **Major** (minor before 1.0): a contract removed, or made incompatible (required input field, removed output
  field, removed permission).
- **Minor:** a contract added, or an optional field added.
- **Patch:** no contract change.

`fellow module:pack --previous <tgz>` compares the surfaces and refuses a version that understates the change
(FW-MOD-015). The `fellow` range of a module states the framework versions it is tested with; `module:install`
never installs a version whose range excludes the installed framework.

## Events

Events carry an explicit `version`. A breaking change to a payload is a new version of the event, emitted next to
the old one until every consumer has moved; consumers declare the version they read.

## Migrations

Migrations are append-only. A released migration is never edited (its checksum is verified by `fellow migrate`);
module migrations follow the same rule and `fellow migrate` refuses to downgrade an installed module.
