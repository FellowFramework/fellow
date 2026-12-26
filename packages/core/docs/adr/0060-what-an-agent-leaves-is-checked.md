# ADR 0060: What an agent leaves is checked before its turn ends

- Status: accepted
- Date: 2026-12-26
- Changes: [ADR 0027](0027-layered-agent-architecture.md) (what the `Stop` hook does)

## Context

Fellow says that it checks architecture, types, queries and tests after every change, and that it writes an Evidence Report. We looked for the
code that does it, and there was none. `fellow check --tests` and `fellow task:evidence` existed, and ran when somebody remembered them. The hook at the
end of a turn read the agent files and the architecture without types, queries or tests. When the agent had changed to a folder inside the project, it read nothing.

An agent that says "done" is believed. When the check comes later, in the pipeline or by hand, the agent no longer has in mind what it did,
and a person pays for the round trip.

## Decision

1. **The hook at the end of a turn runs the check of the project:** `fellow hook stop --check`. It looks at what changed since the session began, commits included,
   and runs the tests of what changed. It is as strict as the script in `package.json`, so it never asks for more than the pipeline does.
2. **What the agent can fix goes back to it. The rest is said to the person:** no database, a plan to finish, an approval to give.
3. **It cannot hold an agent.** With nothing changed, the agent is not sent back twice for the same thing. If it keeps changing the project without
   passing, it is let go after five rounds. In both cases the person reads what does not pass. An error of the hook itself is said, too.
4. **It costs nothing when there is nothing to do.** The content of the session is compared with the content that already passed, and `fellow check --tests` by hand counts.
5. **It has a time limit of its own,** shorter than the one of the tool. A hook that is cancelled by the tool says nothing, and the agent would end as if it had passed.
6. **The Evidence Report is written when a task is going on.** Without a task there is no plan to compare with, and a report would repeat the check.
7. **New projects have it on. The others turn it on** with `fellow agent:setup --gate`, and `fellow upgrade` tells them that it is off.

## Consequences

- Of the 30 mistakes we plant to measure Fellow, 27 send the agent back. They are the same 27 that `fellow check --strict --tests` refuses in a new project. In 28 projects left half
  written, the hook answered in every one.
- The end of a turn that changed something takes as long as the check and the tests of the modules that changed. With one line changed in the module
  where people sign in, which many tests go through, that is 2 to 55 seconds in seven applications in production, and three and a half minutes in the largest one. When nothing changed it is about 0.1 seconds.
- **The hook compares files, and does not know who changed them.** With two sessions in one folder, each hears about the other. The text that goes back to the agent says which files did not change, and that what it did not write is not
  its to fix.
- It runs only in tools with a hook at the end of a turn: Claude Code and Antigravity. For the others there are the instructions of the project and the pipeline.
- The tests of an application run more often, on the computer of who develops. An application whose tests need something that is not there says so to the person at the end of each turn that changes it.

## Alternatives

- **After each edit.** A change is seldom whole after one file, and the agent would be interrupted in the middle with errors that the next edit solves.
- **When the agent commits.** Many end without a commit, and the commit of a person would wait too.
- **Only asking for it in the instructions.** It is what we had. An agent forgets them as its context grows.
