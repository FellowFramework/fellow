# ADR 0051: contracts are checked with values nobody chose

**Status:** accepted. **Preview** until the release candidate ([ADR 0049](0049-beta-with-validations-to-do.md)).
**Date:** 2026-12-24.

## Context

A route contract says what the route accepts, what it answers and who may call it. The pipeline enforces it one request at
a time. Nothing asked whether the handler can keep it.

The tests of a route try the values its author thought of, and the author, a person or an agent, is the one who wrote the
handler: the case that was forgotten in the code is forgotten in the test. What reaches production is always the same few
kinds: an empty text, a number larger than the column, a character PostgreSQL does not store, an output field that is
`null` once a year.

Everything needed to ask better is already declared. The contract is data, the test app runs the real pipeline, and each
test has its own tenant.

## Decision

1. **`app.checkContracts()` runs the routes and compares the answers with the contract.** Five properties, for every route,
   without writing a case:
   - input the contract accepts never answers 5xx;
   - the answer matches `output`;
   - input the contract refuses answers 4xx, and the handler does not run;
   - who may not call (nobody, without the permission, without a tenant) gets 4xx, and the handler does not run;
   - a repeated `Idempotency-Key` gets the first answer, and the handler does not run again.
2. **The limits of every field are always tried; draws come on top.** Shortest and longest text, quotes, accents and
   markup, the ends of a number, an empty list, each choice, `null`, a field left out: one at a time. Then 25 drawn
   inputs, which find the combinations nobody lists. A limit must not depend on luck, so the rest of the input is one the
   route takes, without anything the contract can do without: a drawn input has optional ids that point to nothing, and a
   route that answers 404 to one of them never looks at the limit. A limit the route refuses for a reason of its own (a
   name already in use) is put in up to four other inputs.
3. **The contract is the judge of its own inputs.** Values are built from its JSON Schema, and the contract filters them:
   what a refinement refuses is not sent as accepted. When it accepts none of the values (a check digit), the report says
   which field, and the test gives a value for it.
4. **Handlers run for real, on rows that exist.** `seed` creates them and returns their ids by name, for each route and
   again whenever a case changed them: a route that deletes would otherwise answer 404 from the second case on, and an
   approval needs a row that waits for one. What is drawn holds a mark in the place of each id, so a case still repeats and
   shrinks when the ids are others.
5. **Nothing leaves the computer by accident.** While the check runs, `fetch` refuses every address that is not local, and
   a route that needed one is reported as not verified. Drawn e-mails and URLs are under `.example`. A route that says, on
   purpose, that something is missing (502 to 504, or its own configuration) is not verified either: it is true of the
   computer the tests run on, and says nothing about the input.
6. **It fails the test, shows the input and repeats it.** The message has the input, the error behind the 5xx and the text
   that repeats only that case (`replay`). The input is easy to read: a limit comes with nothing the contract can do
   without, and a drawn case is reduced to the smallest one that still fails.
7. **What was not verified is said:** routes left out, inputs that cannot be drawn, routes no case reached, and routes that
   only refused. A check made of 404s proves nothing: the answer that matters was never compared with `output`.
8. **fast-check is an optional peer dependency.** It draws, shrinks and repeats. Production never loads it, so an
   application installs it only if it uses this check.
9. **Text PostgreSQL cannot keep is the fault of the input.** NUL, and half of a surrogate pair in `jsonb`, answered 500.
   The pipeline now answers 422 with the field, only when PostgreSQL refused it and the input has such a character.
   Handlers that do accept them keep working.
10. **The evidence report counts it.** A route that changed, and whose contract no check verified, is listed under what was
    not verified, with the reason.

## Alternatives refused

- **A ready-made bridge from the schema to fast-check.** None of the published ones supports Zod 4 with fast-check 5, and
  Fellow accepts any Standard Schema library. JSON Schema is what they have in common.
- **Drawing without fast-check.** The drawing is the easy half. Reducing what it found, and repeating it, are what make a
  failure useful.
- **Running it inside `fellow check` for every route.** It writes to the database and runs handlers. That belongs in a
  test the application owns, with its own rows.
- **Failing on a domain error the contract does not declare.** It is noted in `undeclared`. Most applications declare few of
  them, and the first run would fail for documentation, not for behaviour.

## Honest limits

- It checks the contract, not the business: a route that answers 200 with the wrong total passes. Write that rule as a
  test of its own; with fast-check already there, as a property.
- A client that does not use `fetch` (SMTP, a second database, `node:http`) is not stopped. Point it to a test server, or
  leave the route in `skip`.
- Webhooks signed by an outside service are not called: the signature cannot be drawn.
- Only requests are checked. Jobs, workflows and pages are not.
- Drawn values change from run to run, so a run may find what the previous one did not.

## Conditions for reassessment

- Undeclared domain errors start to fail, or stop being noted, before the release candidate, according to what real
  applications show.
- A bridge maintained by fast-check covers Standard Schema.
