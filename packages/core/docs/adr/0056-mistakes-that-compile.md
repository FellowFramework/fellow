# ADR 0056: a mistake that compiles is said before it is merged

**Status:** accepted. *Preview* until the release candidate.
**Date:** 2026-12-25.

## Context

Thirty mistakes that a coding agent typically makes were planted, one at a time, in a new application, and the check that came with it
was asked about each. With 1.0.0-beta.5 it refused eight. Two more were refused only where somebody had run `fellow make:contracts`, seven gave a
warning that stopped nothing, two had no effect by design, and eleven passed without a word: an update without `where`, a query for each row of a list,
a key in the code, a password in the log, an address of the request that the server opens, two people who change the same number at once,
a forgotten `await`.

All of them compile. The tests that exist pass. They show later, with many rows, with two people at the same time, or with somebody who looks for them.

## Decision

1. **Rules that follow a value.** FW-SQL-004 to 007, FW-CODE-007 and 008, FW-ROUTE-015 and 016 read the code through the compiler, from where a value
   starts to where it does harm, through the functions of the application. FW-ROUTE-014 takes from the test of contracts the errors that no
   contract declares.
2. **The linter, for what goes wrong when the code runs.** `fellow check` runs `bun lint` when `bunfig.toml` has `[lint]`. A new project has eight
   rules on top of the default ones, with types: promises nobody waits for, a `switch` that forgets a case, a thrown value that is not an error. None is about style.
   A linter that read nothing is a finding too.
3. **Secrets.** FW-SECRET-001 reads the files git has or would add.
4. **A new project is strict.** Its `bun run check` is `fellow check --strict --tests`, its CI runs the same, and each module gets the test of its
   contracts with its first route.
5. **An application that exists is told, and not stopped.** Every new rule is a warning, the linter is off without `[lint]`, and `fellow make:ci` adds
   the rest when somebody wants it. What the server answered before, it still answers.
6. **A warning about code that is right is answered in the code,** with the reason: `// fellow:allow FW-SQL-006 a request has at most five attachments`.
   What was answered is listed, and never hidden. A migration that destroys data is not answered this way: `fellow approve` is what lets it pass.
7. **Code half written is a finding.** An agent asks for the context, and `fellow dev` reads the project, while somebody writes it. A route without
   its `access` yet does not exist for the other tools, the check says what is missing, and `fellow build` refuses it. When the code of the application
   fails, the answer gives its place, and does not call it a failure of Fellow.

## What was measured

| The same thirty mistakes | 1.0.0-beta.5 | 1.0.0-beta.8 |
|---|---|---|
| Refused by the check a new project comes with | 8 | **26** |
| Refused by `fellow check --tests`, without `--strict` | 8 | 11 |
| No effect by design | 2 | 2 |
| Passed without a word | 11 | **2** |

The two that pass are a property that a Vue template reads and nobody gives it, because the types of `.vue` files are not checked yet, and a wrong sum with a test that
confirms it: only a person who reads that one can know.

The rules were then read against eight private applications, with about 1,670 queries. They made 16 findings, and each was read: eleven times a query for
each item of a list, twice a route that changes data with a permission to read, three times a contract that takes anything. None was false. The three contracts are
right as they are (they answer with a document of somebody else) and are what the comment is for. Reading takes 0.3 to 1.2 seconds. The search for secrets
found none in them, and the linter found 15 assertions that no test ever made, because nobody waited for `expect(…).rejects`.

Projects left half done were given to the commands: 28 states of a new project to 25 of them, and 31 contracts, manifests and settings that nobody had
finished to 16. With 1.0.0-beta.7, 94 of the runs ended in an internal error of Fellow. Now none does.

## Limits

- The mistakes were chosen by who wrote the rules. Others will pass.
- FW-ROUTE-015 is silent when the route uses who is calling only to sign.
- FW-SQL-006 does not know how long a list is, and FW-SQL-007 does not know what else holds the row.
- A rule about code can be wrong, and that is why none of these is an error.
