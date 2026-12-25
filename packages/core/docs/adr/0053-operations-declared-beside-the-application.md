# ADR 0053: backup, alerts and cost are declared beside the application

**Status:** accepted. **Preview** until the release candidate ([ADR 0049](0049-beta-with-validations-to-do.md)).
**Date:** 2026-12-25.

## Context

What takes a public system down is seldom its code. The backup stopped three months ago and nobody noticed. The worker was
not started after the last deploy, and the queue grew in silence. The AI bill of one month cost more than the server.

How often to copy the database, whom to tell and how much may be spent are decisions about the application. They usually
live somewhere else: a crontab, a panel of another team, a contract. Nothing compares what was agreed with what happens, and
whoever reads the code, person or agent, cannot see any of it.

## Decision

1. **`operations` in `defineApp` has three parts: `backup`, `alerts` and `budget`.** Each is optional, and nothing changes
   for an application that declares none.
2. **What is declared is compared with what is seen.** The boot and `fellow check` refuse a declaration that cannot be
   followed. `fellow doctor` fails when the copy is late, when the alerts would reach nobody or when nobody has looked at
   their conditions for three hours. A database that just got these tables has three hours for its first worker: a deploy
   may ask before it starts one. The dashboard and `fellow ops:sheet` show both sides.
3. **Only production is judged.** Nobody copies the database of a developer, and an `.env` may have the real mail server:
   outside production `fellow work` sends nothing, and `fellow doctor` only warns.
4. **Changing it is up to a person.** In a task of an agent, a change to `operations` asks for an approval, like the rest of
   `app.ts`: turning off a backup must not go by unnoticed.

### Backup

- **The server's cron calls `fellow backup --due`, as often as it likes.** The declaration decides whether a copy is due.
  Changing `every` is a change in the code, reviewed like any other, and no crontab is edited.
- **It is not done by `fellow work`.** A complete copy needs a role that ignores row-level security. That credential would be
  within reach of all the code of the application. It stays in the process that copies, and only there.
- **A copy counts after it was verified.** It is read from beginning to end, and the record written in the database moments
  before has to be in it. A copy of the staging database, or of a replica that stopped, is complete, readable and
  useless; this is how it is noticed.
- **Only what `--due` made is deleted, and only after a newer copy was verified.** When copies start to fail, the old ones
  stay.
- **The directory decides what is old, and not the table.** The application can write in the table, and a database that was
  restored has the one of another day. With the date in the name of the file and the manifest beside it, neither a defect of
  the application nor whoever took it over makes the cron delete a good copy.
- **A name is taken before the copy begins.** Two applications may share the directory and the minute of the cron, and the name
  is a date. Whoever creates the unfinished file has the name, and the other takes the next millisecond.
- **A copy belongs to the database that made it.** The manifest has the number PostgreSQL gives to each server and the one of
  the database in it, or the address where the role may not read the first. A database restored from a copy has the table of
  the original, and may have its directory: it deletes nothing of it, and does not say that its copies were lost.
- **A clock that is wrong does not delete in silence.** The dates are by the clock of the database. When the machine does not
  agree with it, or when every earlier copy would go at once, the copy is made, none is deleted, the command fails and says
  why, and the addresses in `alerts` are told. The next copy deletes them: a cron that was away for longer than `keep` looks
  the same as a clock that jumped, and somebody had one interval to look.
- **A copy that was verified is never deleted because something failed after it.** The database may go away at that moment, which
  is when the copy is needed. The next call finds the file and records it.
- **Each call looks for the copies it recorded.** One that is no longer there, or has another size, stops counting: another is
  made at once, and people are told. A copy written inside a container that ends is perfect for a few seconds, and the record
  alone would say every day that all is well.

### Restoring

- **The target is `DATABASE_URL`, and nothing else is taken in its place.** A rehearsal sets that variable by hand while `.env`
  still has the others, and replacing the database in use is the worst that can come of it. `DATABASE_DIRECT_URL` is for
  the same database without the pooler, so it is used after both are asked which database they are, and with which role.
- **Who approves sees the name of the database,** and approves one copy, over that database, one time. The approval is used up
  before the first write: a restore that was killed may have replaced everything, and a person looks before the next one.

### Alerts

- **Three conditions, looked at every minute by the worker:** no recent copy, a job that waits, and requests that fail.
  They are the ones an application can tell about itself. Everything else belongs to a monitoring system, which
  OpenTelemetry already feeds.
- **One e-mail per episode.** It is over after three hours without the condition. Whoever gets sixty messages an hour
  creates a filter for them.
- **"Sent" is what the mail server accepted, address by address.** The others are tried again, at longer and longer waits, up
  to one hour, and once a day after the first day. One that has no answer yet waits for 15 minutes, or a slow server would
  get the same message many times. Sending never holds the queue: a mail server that does not answer is one of the reasons
  for an alert.
- **Who is told is who `app.ts` names now.** The database keeps who was told, and not who should be: a wrong address is
  corrected in the code, like the rest.
- **Whoever looks at the conditions leaves a record of it.** A worker without `NODE_ENV=production`, or with `--no-scheduler`,
  looks at nothing. An alert that never comes and an alert that nobody would send are the same silence.
- **The web process counts its answers in memory and adds them to a row per minute.** Counting in the database at each
  request would cost more than most requests. A process that dies takes at most a minute of counts with it.
- **`/__fellow/ready` says how long the worker has been silent, and does not fail for it.** The worker is who sends the
  alerts, so nobody inside can tell that it stopped. Failing would take a web process that works out of rotation.

### Cost

- **It is a ceiling on what Fellow already measures:** what the providers report for each run, added up by tenant and month.
  Past it, new runs answer 429, and those who are in `alerts` are told once.
- **The run that passes the ceiling finishes.** Its cost is only known at the end, and the answer was already paid for.
- **The cost is recorded apart from the transaction of whoever asked.** The provider charges for the run also when that
  transaction is undone. Inside it, the row of the tenant's month would be held until the end, and its other runs would wait.
- **The price of servers is not in it.** Fellow cannot measure it, and a number typed by hand is not control.

### The sheet

- **`fellow ops:sheet` writes what runs, what is copied, who is told, what is deleted and what is isolated,** in English or in
  Brazilian Portuguese, to attach to a contract. It is generated, so it does not age, and it says what is **not** declared.

## Alternatives refused

- **A field for each condition somebody may want,** or a small language for rules. That is a monitoring system, and there are
  good ones.
- **Copies sent to another machine by Fellow.** Each place asks for a credential and a tool that already exists (`rclone`,
  `restic`, a volume that is replicated). What Fellow can say is that the copy is good.
- **A price per model, to estimate what the provider does not report.** Prices change without notice, and a ceiling that
  counts the wrong number is worse than one that says it could not count.

## Honest limits

- When the whole machine stops, nobody in it can tell. A monitor outside has to look at `/__fellow/ready`.
- A server cloned from its disk, as with a snapshot, has the number of the original. Its copies need another directory.
- A copy on the same disk does not survive the disk. Restoring one from time to time is still the only proof.
- A provider that does not report the cost is not counted, and the log says so once. An interrupted stream is usually not
  reported either.
- It is a logical copy: what was written after the last one is lost. Point-in-time recovery belongs to the database platform.
- The alerts are in English.
