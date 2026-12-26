# ADR 0061: An API begins with keys and limits, and a person makes the keys

- Status: accepted
- Date: 2026-12-26
- Completes: [ADR 0036](0036-pre-auth-rate-limits-service-api-keys-and-production-openapi.md) (service API keys), [ADR 0058](0058-locks-that-hold-while-the-application-runs.md) (locks while the application runs)

## Context

Fellow presents the template `api` with API keys and rate limits. Both existed as functions, and the template used neither: it had one public route, no database and
no login. Whoever wanted a key had to write a route that calls `createApiKey`, and to protect that route somebody had to be signed in already. The first key had
no door to come through. Three applications that use Fellow had each written its own.

## Decision

1. **`fellow new --template api` has what it is presented with:** PostgreSQL, API keys of a tenant (`permissionsOnly`), a limit in every route, and `GET /api/whoami`, a route that needs a permission and
   says whose key it is. Its test makes real keys, and shows what each one does not do. The first steps end with a key that works.
2. **Four commands: `fellow apikey:create`, `list`, `rotate` and `revoke`,** over the functions that existed, with the same audit. The author in the audit is who runs the command.
3. **A key is made for something that exists.** A permission or a role that no module declares is refused, with the name that was probably meant. A key with a wrong name would be answered with 403 for ever, and
   nobody would know why.
4. **In production, or in a database of another computer, a person confirms:** at the terminal, or before, with `fellow approve secrets "<command>"`, for one time. It is the lock that the commands of entitlements have. There it is
   turned on in `app.ts`, because the commands existed before it. These are new, and have it always.
5. **The key appears once, on the screen of who runs the command.** It is not in the log of commands, in the audit, in a list or in what an error says. No MCP tool makes or shows one: what a tool answers stays in the conversation of
   the agent, and in whatever keeps it.
6. **`fellow check` recognises a Fellow key written in the code, and the logs hide it,** as they do with the keys of others.
7. **What would refuse a new key is said when it is made:** an application that accepts no keys (FW-KEY-001), or a module that is not active for the tenant (FW-KEY-002). A key for everything (`*`) is refused: it would also open the
   operations dashboard, which shows every tenant.

## Consequences

- **`fellow new --template api` needs a PostgreSQL to run its tests,** with the `docker-compose.yml` that it brings. An API without a database is asked for in the stack: `{"kind":"api","database":"none"}`.
- The limit is of 120 requests a minute in each route for each key. It counts in the memory of the process: an application with more than one uses `FELLOW_CACHE=postgres`. It comes after the login, so a request with a wrong key costs one query by
  index. A limit by address before the login is one more line (`rateLimit({ by: 'ip', … })`), and it is left out because many customers may come from one address.
- An agent that runs `apikey:create` in development sees the key of a database that is only of this computer, and its hook does not stop it. In production it is the command that refuses without a person, whoever calls it, with a
  hook or without one. Who runs it sees the key, so the person runs it alone.

## Alternatives

- **A screen that makes the keys, in the template.** It is what a product ends up with, and it needs people who sign in. An API may have none.
- **A key in the seed of the project.** A key that is the same in every copy of a project ends up in production.
- **An MCP tool.** See 5.
