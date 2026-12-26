# ADR 0065: Tests can run as what ships, and the compiler makes the edits

- Status: accepted (*Preview*)
- Date: 2026-12-26
- Completes: [ADR 0042](0042-typescript-7-1-as-the-type-checker.md) (TypeScript for agents), [ADR 0044](0044-bun-check-default-and-aot-profile.md) (the ahead-of-time profile)

## Context

Bun 1.5 and TypeScript 7.1 were read for what helps an agent write less and what stops a mistake earlier. Each item was tried on the reference application before it was adopted:

1. **The tests ran in the interpreter, and production runs machine code.** `bun test --aot` compiles the tests and what they import, as the build does. The 25 tests of the reference application pass under it, in 7.8 s and not 6.4. The 202 of a larger one take 42.9 s and not 40.9.
2. **To change a name, an agent looked for it, opened each file and wrote each edit.** The language server that comes with TypeScript 7.1 answers with every use, in `.vue` files too.
3. **An import that is missing cost a round trip:** the check says it, the agent opens the file and writes it.
4. **An error of production said a line of the build.** `./.output/server/index.compiled.mjs:1884` is a file that nobody edits. `fellow errors` had no place at all for an error of the ahead-of-time executable, and under `--profile production` each build moved the lines, so the same error began a new group.
5. **A new project installed a version of a package minutes after it was published.** Most versions published by who stole an account are taken down within hours.

## Decision

1. **`fellow test --aot` and `fellow check --tests --aot`,** and the workflow of a new project uses it. Fellow no longer takes modules out of Bun's cache where the tests of an application would see it, because then Bun compiles another program than the one that ships. Compiled code loads no file by a path made while it runs, and the framework finds the files of the modules so: `--aot` writes `.fellow/local/aot-files.ts`, a list with a constant path to each one, as the build of production has.
2. **`fellow rename <file> <name> <new-name>`.** The types are checked with the new name before anything is written: when one breaks, nothing is. Where the old name is still written as text, the answer says it, and a person or an agent decides.
3. **`fellow fix` writes a missing import** when only one place exports the name, and never one of the inside of another module.
4. **The build keeps where each line came from,** with the maps of Nitro, in `server/stack-maps.json` beside the executable or the server. It has positions and no source code. At the first error the server reads it, and the log, `fellow errors` and `fellow diagnose` say `modules/notes/services/total.ts:12`.
5. **A new project waits one day for a version of a package,** except for the packages of Fellow, and its workflow has a job with `bun audit`.
6. **Three stricter options in the `tsconfig.json` of a new project,** which the framework follows too: `erasableSyntaxOnly`, `noFallthroughCasesInSwitch`, `noImplicitOverride`.

## Consequences

- A rename across three files, one of them `.vue`, takes 1.6 s and one command. One across eight files of a larger application takes 4.4 s.
- `stack-maps.json` has about 490 kB in the reference application, and the first error of a process took 11 ms where the next ones take 1. A build takes about 0.2 s more (1.80 to 1.99 s), and what a request costs did not change. Without the file, a stack is as it was. `--profile compiled` still says the lines of the executable, because Bun splits that code again.
- `minimumReleaseAge` takes no `*` in its exceptions, so the packages of Fellow are named one by one. With three days, Bun left out Nitro, whose only version in range was younger, and said nothing: that is why it is one day.
- Tests that import a `.vue` file print a warning of Bun under `--aot`, because there it does not run the content mapper.

## Measured, and not adopted

- **Zod without generated code (`jitless`) in the executable.** Generated code runs without a JIT there, and it is still twice as fast: 31,000 lists of 50 rows per second, and 14,000 without it. Under the JIT it is 130,000.
- **`--explain` in `fellow check`.** It found one line of Fellow, outside the path of a request, and ten in Zod: nothing that an application can act on.
- **`exactOptionalPropertyTypes` and `noImplicitReturns`.** The first gives 175 errors in the framework, and the second refused only functions that rightly return nothing.
