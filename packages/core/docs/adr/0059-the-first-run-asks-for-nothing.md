# ADR 0059: The first run asks for nothing

- Status: accepted
- Date: 2026-12-26
- Changes: [ADR 0022](0022-stack-advisor-and-blueprints.md) (what each template writes)

## Context

The quickstart is published in four places: the site, the documentation, the README of a new application and `fellow_get_quickstart`, which agents
call. We ran it as it was written, in an empty folder, for the seven templates. **It stopped in all of them:**

1. `cp .env.example .env` left `FELLOW_SECRET` empty, and `fellow doctor` ended with an error.
2. Nothing said where the database comes from. Only `fellow new --stack` wrote the compose file that has the two roles.
3. With a database up and empty, `fellow doctor` failed because a table of the framework was not there. As the quickstart says
   `doctor && migrate`, the command that creates the table never ran.
4. Templates without a database were told to migrate one, and the Astro site to copy a file it does not have.
5. In an application that ran, nobody could sign in, and nothing mentioned the script that creates a person. The dashboard that the `saas` template announces answered 404, and no role could open it: `fellow check` refused the permission in every module.

Our checks were green. Each of them set the secret and the database by itself, as someone who knows Fellow does.

## Decision

1. **The secret of a computer is made by `fellow dev`,** once, in `.fellow/local/dev-secret`: 32 random bytes, readable by its owner only, in a folder that keeps itself out of git. The other
   commands read it. With `NODE_ENV=production` or `FELLOW_ENV=production` it is neither made nor read, and a missing `FELLOW_SECRET` is still an error there.
2. **Every template with a database writes the compose file and the two roles.** `docker compose up -d --wait` ends when the roles exist. The port is
   `POSTGRES_PORT`, for who already has a PostgreSQL.
3. **`fellow doctor` warns about what the next command solves:** migrations and modules still to apply, and the secret on a development computer.
   What nothing solves by itself (no database, a role that is a superuser) is still an error, and says the command that starts one.
4. **The steps belong to each template** (`quickstart.stepsOf` in the manifest). `fellow new`, its README and `fellow_get_quickstart` take them from there. Up to a person who
   signs in, no step has a blank to fill.
5. **The `saas` template has the dashboard on,** and a role, `accounts.operator`, for who runs the installation. A role of any module may grant `fellow.ops.view`.
6. **A test follows the list:** each command must exist in the application it is for. Before a release the seven lists run for real, in an empty folder.

## Consequences

- An exit code changed: with a new database, or without the secret outside production, `fellow doctor` ends with 0, and it ended with 3. A pipeline that relied on
  that must say that it is production, as the documentation of the deployment already asks.
- On a server without `NODE_ENV=production`, a missing secret is a warning and no longer an error. The message says that a server needs its own. The ahead-of-time executable
  is always in production.
- Who has another PostgreSQL in the port reads what to change, in the example of the environment and in `fellow doctor`.
- `modules/accounts/seed.ts` of a new application takes the name of the tenant and makes the password. On the command line, a password stays in the history of the
  terminal and in the list of processes.

## Alternatives

- **A fixed secret in `.env.example`.** It is in git, the same for everybody, and somebody takes it to a server.
- **`fellow new` writing `.env`.** The quickstart copies the example over it, and the secret of a server would begin its life in a file that a command made.
- **SQLite for the first run,** as other frameworks do. Row-level security, queues and the types of a query would be others: the first day would not be a sample of the second.
- **One command that does everything.** It hides what each step is for, and the steps are few now that they work.
