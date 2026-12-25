# ADR 0052: a module declares what it wants, and Fellow writes the how

**Status:** accepted. **Preview** until the release candidate ([ADR 0049](0049-beta-with-validations-to-do.md)).
**Date:** 2026-12-24.

## Context

A module already declares what a route accepts and who may call it. How to search and how many times to try an e-mail again
were still written by hand, in each application.

They are the decisions people get wrong without noticing. A search that does not find "João" by "joao" looks like a missing
record. An index that row-level security cannot use looks like an index. Five attempts in a row look like a retry policy.
None of them is a decision about the business: the business says "people look for documents by title and summary".

## Decision

1. **The intent is a field of a declaration that exists.** No new concept, no new file kind
   ([ADR 0014](0014-agent-first-code-principles.md),
   [ADR 0037](0037-agent-first-contract-completions-and-product-boundary.md)). What is written by hand keeps working
   and keeps winning.
2. **What Fellow decides is code or SQL the application can read.** The search is generated into the module: a migration,
   two queries, a route and a test. Nobody has to trust a query they cannot see, and changing it needs no exception from the
   framework.
3. **`fellow check` compares the intent with what exists,** because a declaration nobody verifies becomes a comment.

### Search

`search: ['title', 'summary']` in `defineEntity`, and `fellow make:search`.

- **A stored column and a btree index.** Under forced row-level security PostgreSQL only gives an index the operators marked
  `LEAKPROOF`. The text search (`@@`), trigrams and `like` are not, so a GIN index is written on every insert and never
  read. A comparison of ranges is, and answers "starts with" in 0.2 ms.
- **"Every word, anywhere" reads the tenant's entries in the index.** It costs the same whatever is typed: 20 to 25 ms for
  100 thousand rows. Without the search, a word that few rows have took 160 ms. A word that most rows have was faster, 0.5
  ms, because the reading by date finds a page early; the constant cost is the one a person can count on.
- **The database folds the text, in one function used on both sides.** What was typed and what is stored go through
  `fellow_fold`. It needs no extension, which managed databases may not have and an application role cannot create.
- **Only 600 characters.** An entry of a btree index holds 2,704 bytes, and a character takes up to four.
- **The function does not change once released:** the column was computed with it, and every application would have to
  rewrite its tables. That is why it already knows the quotes, dashes and spaces that come from word processors.
- **The table is vacuumed after the migration** (`-- fellow:vacuum <table>`). Before that, the same query took 170 to 220 ms:
  PostgreSQL does not trust an index alone on a table that was just rewritten.

### Queue

`work: 'delivery' | 'collection' | 'once'` in `defineJob`.

- **Purposes, not numbers.** The default (5 attempts, 5 seconds apart, doubled) is over in about a minute. It suits a job
  that lost a race in the database, and not a mail server that is out for half an hour. Few people know that when they write
  `maxAttempts: 5`. The three purposes cover what applications had tuned by hand; a number the job sets still wins.
- **`once` is a promise about lost workers too.** "At least once" is right for almost everything, and wrong for a charge. A
  job of this kind that was interrupted goes to the dead state, with the reason, and a person decides, about that one:
  retrying every dead job at once leaves it out. The promise starts with the handler. What fails before it, such as a worker
  that does not have the job yet, did nothing and is tried again.
- **The queue is not part of the purpose.** A worker serves the queues it was told to. A job that moved to a queue nobody
  serves would wait forever.
- **Two things the queue did wrong are fixed with it.** A job was held for the longest timeout among all jobs, so one of 15
  minutes made every other wait 15 minutes after a crash. And a job that brought its worker down was taken over again
  without end; now it is given up after its attempts and one more. The jobs that ran next to it were lost as often and would
  be given up too, so a worker takes back only one lost job at a time.

## Taken out before the release: a declared cache

A third intent was written with these two: `fresh: { seconds: 60, per: 'tenant' }` on a route, with Fellow choosing the key,
the place and the moment to forget. Two reviews, one after the other, found ways for a handler to read something of the
caller that the key did not have, and then the answer of one person reaches another. Each way had a fix, and nothing said it
was the last one.

A cache written by hand has the same risk, and there somebody chose the key. A declaration says that nobody needs to, so it
has to be right for every handler. It moves to 1.1. The question to settle first is how a route proves what its answer
depends on, instead of Fellow looking for what it must not depend on.

## Alternatives refused

- **`tsvector`.** It would know plurals, one language at a time, but reads and tests every row of the tenant, and does not
  complete what is being typed.
- **An index on the expression, without a column.** The expression calls a function that is not `LEAKPROOF`, so row-level
  security keeps it from the index too, and PostgreSQL does not read such an index without the table.
- **A search service apart (Elasticsearch, Meilisearch).** Another process to run, another copy of the data, and the isolation
  between tenants written again. Nothing stops an application from using one.
- **Queries hidden in the framework (`search(document, text)`).** Shorter to call, and the first filter of the application
  (status, owner, year) would need a way to describe conditions, which is an ORM.

## Honest limits

- Plurals, synonyms and typing mistakes are not found, and nothing is ranked.
- The cost of `words` grows with the rows of the tenant: 0.2 s with one million (2.6 s written by hand, for a word that few
  rows have).
- PostgreSQL 14 to 17 fold with the rules of the database's locale. The only difference seen is `ß`, equal to `ss` from 18 on.
- A row that is read whole brings the column: a list with `select *` was 3% slower, and as fast as before with the columns
  by name.
