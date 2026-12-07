---
name: framework-release
description: Executes the Fellow Framework pre-release verification checklist (version sync, changelog, typecheck, full test suite with PostgreSQL 19, docs:check, agent:check, npm-before-push order). Don't use for routine feature work or bug fixes.
---

# Fellow Framework Release Procedure

Never run `bun run publish:npm` or `git push` on a version bump without explicit maintainer approval.

## 1. Pre-flight verification

```bash
bun run typecheck
bun packages/cli/src/bin.ts docs:check --framework
bun packages/cli/src/bin.ts agent:check --strict
bun --no-env-file test packages
```

Run the full suite with a disposable PostgreSQL 19 `NOSUPERUSER NOBYPASSRLS` container so zero database tests are skipped.

## 2. Synchronize release metadata

Verify identical version across:
- `packages/*/package.json` (all 7 packages)
- `packages/core/src/version.ts` (`FELLOW_VERSION`)
- `CHANGELOG.md` (`## <version>`)

## 3. Publish order (only after explicit maintainer OK)

1. Run `bun run publish:npm`.
2. Verify `npm view @fellowframework/<pkg> dist-tags` for all 7 packages.
3. Push the version commit to `main` so `.github/workflows/release.yml` tags and creates the GitHub release.
