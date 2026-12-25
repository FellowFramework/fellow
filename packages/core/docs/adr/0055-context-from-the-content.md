# ADR 0055: the context of a request comes from the content of the project

**Status:** accepted.
**Date:** 2026-12-25.

## Context

`fellow context --pack` promises an agent the code its task needs, within a number of tokens. Nobody had measured it against
the simplest alternative, which is to search the project for the words of the request and open what comes first.

It was measured with changes people really made. For each one, the project is taken as it was **before** the change, the
question is the title of the commit, and the answer is right when it shows the files, and the lines, that the commit then
changed. Every way of answering gets 6,000 tokens. The pack lost by far: it showed 12% of the files, and the plain search 37%.

The reasons were plain to see in the packs:

- It searched names and summaries, and not what the files say. A commit that speaks of a "notice of a lost parcel" found
  nothing, because the words are in the text of a page.
- Components, helpers and styles in `src/` were not in it at all: no contract names them.
- More than half of the tokens went to the project's instructions, which an agent has already read, to tests and to documentation.
- From each file it showed the first lines, and not the ones that matter.

## Decision

1. **Files are ranked by all they say.** BM25 over the path, the contracts (routes, permissions, tables) and the whole content. Every file of code in
   `modules/` and `src/` takes part, whether or not a contract names it.
2. **What is tied to a good answer rises with it.** A file gets 30% of the score of the best file it imports, that imports it, or that a
   contract links it to: the page of a component, the migration of an entity.
3. **A request may be in another language than the code.** Fellow knows the words of the trade in eleven languages. The translation of a word the
   project does not have counts as much as the word; of one it has, 30%.
4. **From each file, the places that have the words.** Three lines around each, the best places first. The first file takes at most
   10% of the tokens, and from the fifth on at most 5%. Around twenty files fit, instead of six.
5. **Tests and documentation are named, and not shown.** The instructions of the project are left out.
6. **One ranking for everything.** The list of `fellow context`, the pack and the first context of `fellow task:new` come from it. In the list the
   code comes first; one result in ten is a test and one a section of documentation, and more only where there is little code on the subject.
7. **What is counted is what is sent.** `usedTokens` counts names, line numbers and, with `--json`, the escapes. Without `--json` the same
   tokens carry more code, and the instructions of new projects ask for it that way.

## What was measured

The numbers of the decision were chosen on 85 changes of four private applications. They were then frozen and tried on 115 changes of
three others, which had no part in choosing them. A fix that came after, for a request in another language than the code, did not
move the result:

| 6,000 tokens | Files of the change shown | All of them shown | Lines of the change shown |
|---|---|---|---|
| Pack until 1.0.0-beta.6 | 12% | 5% | 5% |
| Search the words, read the files in order | 37% | 19% | 34% |
| Search the words, read around each match | 39% | 21% | 35% |
| **Pack from 1.0.0-beta.7** | **74%** | **53%** | **34%** |

To show 74% of the files, the plain search needs about 42,000 tokens. The list of `fellow context`, without excerpts, went from 8% to 41% of the files
in its first ten results (measured on the 85). It would be 47% with no place for tests and documentation: that is what naming them costs. The search takes a tenth of a second on applications of up to 380 routes, as before.

**It finds the files, and does not replace reading them.** In the exact lines it ties with the plain search: an agent still opens the
files it will change. Whether a whole task costs less with it was not measured here: that takes real agents doing the same work with and
without the pack.

## What did not help

- The history of the repository: files that change often, or that changed in commits with similar titles.
- Reducing words to their stems. Comparing the first seven letters did better.
- Whole functions instead of lines around a match.

## Limits

- The question was the title of a commit, which somebody wrote knowing the answer. A vaguer request finds less.
- The applications are of one team, and their code and commits are mostly in Portuguese.
- Files the change created are not counted: nothing could show them.
