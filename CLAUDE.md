@AGENTS.md

# Notes for Claude (AGENTS.md above applies to every agent)

The documentation site lives in the sibling repository and only displays `packages/core/docs`: see
`../CLAUDE.md` for what a framework change owes the site.

## Database tests
Without `DATABASE_URL` in `.env`, 39 tests are skipped and the suite still reports success. To run them all, use
a PostgreSQL 16 role that is not a superuser and apply the migrations to that same database:
`cd examples/records && bun fellow migrate`, with its `.env` pointing at the same database.

## Releasing to npm
The rules are in `fellow docs versioning`; `bun run publish:npm` (see `scripts/publish-npm.ts`) does the
publishing and can be rerun, since it skips what is already on npm. What the script cannot do:

- npm asks for 2FA: the command prints an `npmjs.com/auth/cli/...` link that expires in about five minutes. Run it
  in the background, open the link in Chrome and ask Hermes for the code while he is at the keyboard (ticking
  "do not challenge for 5 minutes" covers the four packages).
- Afterwards, check `npm view @fellowframework/core dist-tags`, and in an empty directory
  `bunx @fellowframework/cli new demo && cd demo && bun install && bun fellow check`.

## Traps
- Nitro with `builder: 'bun'` targets `node` outside the `bun` preset: dev and the `static` preset need
  `bunConfig.target = 'bun'` (`packages/build/src/nitro.ts`), or the build fails on `node:bun`.
- In `definePage`, `document.head` and `document.body` are trusted HTML: every value goes through `escapeHtml`.
