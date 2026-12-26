# ADR 0062: What applications did by hand

- Status: accepted (*Preview*)
- Date: 2026-12-26
- Completes: [ADR 0057](0057-the-browser-side-is-checked-too.md) (the check of the screens), [ADR 0038](0038-harness-independent-guarantees-and-measured-agent-context.md) (the log of the MCP server)

## Context

Eight applications in production, and the lists their teams keep of what they miss in Fellow, were read for what each had solved by itself, and for what had gone wrong without a word:

1. **A screen could be broken and pass the check.** The type checker reads a `.vue` file through a mapper that forgives a tag left open or a `v-else` on its own. Of seven screens broken on purpose, the check said nothing of four. The
   build stopped at them.
2. **A component with an ordinary `<script>` came out empty in the build.** It appeared in `fellow dev`. The build and the server left its template out, in every published version. A `v-else` on its own in that template was ignored.
3. **`defineProps<Props>()` with a type of another file did not compile,** so a component could not say its props with a type that the application has.
4. **Seven of the eight wrote the same lock by hand,** in twenty places: `pg_advisory_xact_lock(hashtextextended('…' || tenant, 0))`. Outside a transaction that line locks nothing and says nothing, and without the tenant in the key one customer waits
   for another.
5. **Two had a script of their own** to queue a job, or to activate a module for every tenant.
6. **A migration that `make:migration` wrote and nobody filled in was recorded as applied,** and from then on it could not be written.

## Decision

1. **The check compiles the screens, with the compiler of the build,** for the browser and, when the application draws pages on the server, for the server too: FW-PAGE-005. It costs from 0.1 to 1.5 seconds in applications of 9 to 162 components.
2. **Every kind of component is compiled the same way in development, in the build and on the server.** What has no `<script setup>` has its template compiled apart, and an error there stops the build.
3. **Vue reads the types of other files, and Bun finds the files.** Vue asks TypeScript where a module is; Bun answers, which knows `~/` and the packages as the application does, and the types of a package are where it says (`types` in its
   `package.json`). `fellow dev` follows the files that types came from: a change there reaches the browser and the server.
4. **`lock(key)`** is the line that the seven wrote, with what they had to remember: the tenant is in the key, and outside a transaction it is refused.
5. **`fellow queue:dispatch`, `fellow schedule:run` and `fellow module:activate --all-tenants`.** They go by the doors that exist: the schema of the job, the key of the minute of the scheduler, the approval of the entitlements. A person who names a tenant gets that tenant, also when
   it is suspended; the scheduler leaves those out, and so does `schedule:run`.
6. **A migration with only comments is left out, and said** (FW-MIG-007). It is recorded when it has a statement. What an earlier version recorded stays as it is: what is recorded never runs again, also when it was nothing. That file may be deleted, and the
   statement goes in another.
7. **Two files of a folder that only upper and lower case tell apart are said** (FW-ARCH-005). Bun looks the name of a file up without looking at the case: an import of one loads the other, or finds none. The names of folders it tells apart, and so
   does whoever reads a file from disk, so of those nothing is said.
8. **What the MCP server refuses is in its log too,** with the reason and without the values of secrets. The log had only the calls that ran a command, and the page says that every call is there.
9. **A variable that nobody set is the environment, and not the code.** The tests that could not start for want of it end with 3, with its name.

## Consequences

- The new rules are warnings. In the eight applications, the example and the seven templates they accuse nothing, so `--strict` stops nobody that was right.
- **A prop whose type is imported and has a `boolean` in it is now declared as one.** That is what Vue does with a type written in the component: absent, it is `false`, and not `undefined`.
- Vue reads types, and does not compute them: `z.infer<…>` as the whole argument of `defineProps` is refused, with the file and the line of the type. As the type of one prop it is accepted, because then there is nothing to find out.
- `lock()` keeps a connection while it waits, as any query of an open transaction does.

## Alternatives

- **A lock with a term, in a table or in Redis.** It is what a job of minutes needs, and it can end while the work goes on. The lock of the transaction ends with it, and that is what the applications had written.
- **`pg_advisory_lock`, of the session.** It has to be released, and with a pool of connections the one that releases may be another.
- **To let the build say what is wrong with a screen.** It says it to whoever publishes. An agent runs the check at the end of each turn.
- **To refuse a migration with only comments.** Who generated it and is writing it now has done nothing wrong.
