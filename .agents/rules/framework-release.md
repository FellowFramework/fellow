---
trigger: model_decision
description: "Apply when bumping package versions, editing CHANGELOG.md, publishing @fellowframework/* packages to npm, or touching .github/workflows/release.yml."
---

# Framework Release Rules

- Never publish `@fellowframework/*` to npm or push a version bump to `main` without explicit maintainer confirmation in the conversation.
- All 7 packages in `packages/*/package.json`, `FELLOW_VERSION` in `packages/core/src/version.ts`, and a matching `## <version>` heading in `CHANGELOG.md` must stay strictly synchronized.
- Always publish to npm (`bun run publish:npm`) **before** pushing the version-bumped commit to `main` (pushing `main` triggers the GitHub tag and release workflow).
- After publishing, verify `npm view @fellowframework/<pkg> dist-tags` for all 7 packages and align `latest` if npm applies dist-tags out of order.
- `@fellowframework/ask` builds compiled `dist/` during publish; verify its entry points and tests pass before releasing.
