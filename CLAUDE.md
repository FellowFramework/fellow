@AGENTS.md

# Notes for Claude (AGENTS.md above applies to every agent)

The documentation site lives in a sibling repository and only displays `packages/core/docs`; `../CLAUDE.md`, when
present, says what a framework change owes the site.

## Database tests
Without `DATABASE_URL` in `.env`, the database tests are skipped and the suite still reports success. To run them
all, use a PostgreSQL 19 role that is not a superuser, and apply the migrations to that same database with
`cd examples/records && bun fellow migrate` (its `.env` pointing at it). A disposable `postgres:19-alpine` container
with a `NOSUPERUSER NOBYPASSRLS` role is enough. The tests of two roles (`packages/cli/tests/roles.test.ts`) also need
`FELLOW_TEST_OWNER_DATABASE_URL`: an empty database that belongs to another role like that one, which they erase.

Tests that spawn the CLI in `examples/records` read that app's `.env`, so they can pass here and fail in CI, which has
none. To reproduce CI, move `examples/records/.env` away and run `bun --no-env-file test packages`; a test that needs
the database there must `skipIf(!process.env.DATABASE_URL)`.

## Releasing to npm
Rules in `fellow docs versioning`; `bun run publish:npm` publishes and can be rerun, since it skips what is
already on npm. Publish only with the maintainer's OK, and before pushing the version (the push creates the tag).
With a granular token that bypasses 2FA in `~/.npmrc`, the script publishes and moves `latest` on its own;
without one, npm asks for 2FA through an `npmjs.com/auth/cli/...` link (about five minutes) and the script prints
the `latest` commands left for the maintainer. Afterwards read `npm view @fellowframework/<package> dist-tags` for
every package: after two releases in a row npm may apply the `latest` moves out of order, so re-run
`npm dist-tag add @fellowframework/<package>@<version> latest` where it lags.

## Commits and attribution
- Never add `Co-Authored-By`, `Claude-Session`, `Generated with Claude Code`, or any AI attribution trailer or footer to commits, PRs, issues, or tags (in local or remote/web sessions).
- Never set git author/committer name or email to Claude/Anthropic; keep commits under the maintainer's GitHub noreply identity.
- Enable the versioned git hooks on local clones with `git config core.hooksPath .githooks`.

## Traps
- Nitro with `builder: 'bun'` targets Bun only for the `bun` preset, in the stable release too: dev and the `static`
  preset need `bunConfig.target = 'bun'` (`packages/build/src/nitro.ts`), or the build cannot import `bun`.
- In `definePage`, `document.head` and `document.body` are trusted HTML: every value goes through `escapeHtml`.
- `@fellowframework/ask` is the one package used outside Bun: it ships compiled `dist/` (not in git), built by
  the publish script. Its tests read `examples/records`, so a change there can break them.
