# ADR 0054: who gets in, what goes to production and what a tenant has wait for a person

**Status:** accepted. **Preview** until the release candidate ([ADR 0049](0049-beta-with-validations-to-do.md)).
**Date:** 2026-12-25.

## Context

Fellow says that a person approves risky changes. A migration that destroys data, a restore, an export and the publishing of
a module were stopped by the command that does them. The rest of the list was weaker than it looked:

- **Access** was asked for only inside a task (`fellow task:new`), by the names of the files. An agent that started no task
  could take the password check out of the login, and `fellow build` accepted it. One that did had to ask for a comment in
  `app.ts`.
- **`deploy.production`, `entitlement.change` and `secrets`** were names no command asked for.

A question asked too often is answered without reading. The rules below were chosen by replaying them over the history of
applications that exist, and not by what sounds safe.

## Decision

1. **The access of an application is a file, and the file is a ceiling.** `.fellow/access.json` has what each role may do, whom
   each route, page and channel answers, the lines that refuse somebody, and the digests of the code that signs people in, of
   the policies and of the options of `app.ts` that decide access. `fellow approve` shows what is different, in one line
   each, and writes it.
2. **Only more access waits.** A permission taken away, a route that starts to ask for a login and a new route with a
   permission stop nobody. A role that gains a permission, a route that opens, a check that leaves its module and a login
   that changes do.
3. **The build refuses, and not only the task.** Whatever goes to production passes through `fellow build`. It builds to the end
   and then removes the result: an agent learns whether the code compiles, and nothing is left that could be shipped.
   `fellow check` warns while the code is written, and fails with `--strict`.
4. **Without the file it refuses too.** `approvals: ['auth.change']` in `app.ts` asks for the lock, and an image that did not get
   `.fellow/` looks the same as an application nobody looked at. `fellow new` writes the option and records what the
   template gives as the starting point. An older application has the lock after its first `fellow approve auth.change`.
5. **It is asked once.** In an application with the lock, a task no longer asks for `auth.change` by the files it touched.
6. **What goes to production is a commit somebody approved.** `operations.deploy.run` says the command, and `fellow deploy` runs it.
   It refuses files that are not in the commit, errors of `fellow check`, and access or destructive migrations nobody
   approved. The person sees the commits and the migrations that came after the last one. The approval is for every file
   of the commit and for the command, so running it again asks nothing, and neither does committing the approval.
   `fellow deploy --check` is for the first line of a script or a job of CI.
7. **What a tenant has, when the application asks for it.** With `entitlement.change` in `approvals`, the commands that turn a module
   on or off, or grant and revoke an entitlement, ask in a terminal, or take an approval for one command, on one database,
   one time. Development on a database of the same computer is not asked. It is an option because scripts call these commands
   today, and nothing that works stops working in the beta.
8. **The hook asks before the tools of others.** `wrangler deploy`, `docker push`, `kubectl apply`, `gh secret set`, `vault kv get` and the
   command `operations.deploy.run` declares need a person to confirm. Printing `.env` does as well: it was allowed, and
   what it prints goes to the provider of the model. Fellow itself has no command that writes a secret, and `fellow token`
   does not run in production.
9. **The person hears it from the tool.** When the agent stops, Claude Code shows the person what waits for them. The agent gets no
   other turn for it.

## What was measured

**Noise.** Each of the last 40 to 60 changes in the main line of six private applications was compared with the one before it.
Of 300, 30 would have waited: 17 changed code that signs people in, 9 had a new public route, and 4 each gave a role more, changed
whom a route answers, took a check out of its module or changed an option of `app.ts`. Some did more than one. The other 270 would
have stopped nobody.

**Hooks.** In Claude Code 2.1.358 the question of a hook holds with permissions turned off (`bypassPermissions`). With a person
there it appears on the screen; in `claude -p`, with nobody to answer, the command is refused.

## Limits

- It is a control of the process, and not a barrier against whoever has a shell ([ADR 0038](0038-harness-independent-guarantees-and-measured-agent-context.md)). An agent
  runs as the user of the system: it can write `.fellow/approvals.json`, or answer a terminal it opened. Review both files
  in the code review, and keep the credentials of production where the agent does not reach.
- The functions a login calls are not followed, and SQL that decides who sees what is not read. The first is for the tests, and the second for
  row-level security.
- A check written in another way waits like one that left: the comparison is of text.
- The script of a deploy, called directly, is stopped by the hook alone. With `fellow deploy --check` in its first line it is
  stopped without one.
- The hook knows the tools in its list. One that is not there goes through.

## Alternatives

- **An error in `fellow check`.** An agent would have an error it cannot fix, and would look for a way around it.
- **Every change to files named after authentication.** It is what existed: it asks for a comment and misses a role in
  `module.ts`.
- **Only the hooks.** They exist in the agents that run them, and not in the rest.
