@AGENTS.md

# Notes for Claude (AGENTS.md above applies to every agent)

The documentation site lives in a sibling repository and only displays `packages/core/docs`; `../CLAUDE.md`, when
present, says what a framework change owes the site.

## Database tests
Without `DATABASE_URL` in `.env`, the database tests are skipped and the suite still reports success. To run them
all, use a PostgreSQL 16 role that is not a superuser, and apply the migrations to that same database with
`cd examples/records && bun fellow migrate` (its `.env` pointing at it).

## Releasing to npm
Rules in `fellow docs versioning`; `bun run publish:npm` publishes and can be rerun, since it skips what is
already on npm. npm asks for 2FA through an `npmjs.com/auth/cli/...` link that expires in about five minutes: run
the script in the background, open the link in the maintainer's browser while they are at the keyboard, and ask
them to tick "do not challenge for 5 minutes". The `latest` dist-tag needs a second round of 2FA that a
background run cannot answer; the script prints the commands left, which the maintainer runs in a terminal.
Afterwards read `npm view @fellowframework/<package> dist-tags` for every package.

## Traps
- Nitro with `builder: 'bun'` targets `node` outside the `bun` preset: dev and the `static` preset need
  `bunConfig.target = 'bun'` (`packages/build/src/nitro.ts`), or the build fails on `node:bun`.
- In `definePage`, `document.head` and `document.body` are trusted HTML: every value goes through `escapeHtml`.
- `@fellowframework/ask` is the one package used outside Bun: it ships compiled `dist/` (not in git), built by
  the publish script. Its tests read `examples/records`, so a change there can break them.
