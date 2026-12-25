import { SQL } from 'bun'
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileDigest, readApprovals, recordApproval, restoreDigest } from '../src/agent/approvals'
import { hashContent } from '../src/agent/snapshot'
import { hold } from '../src/backup-commands'
import { renderSheet, type OperationsSheet } from '../src/operations-sheet'

const bin = join(import.meta.dir, '../src/bin.ts')
const app = join(import.meta.dir, `.tmp-declared-${process.pid}`)
const enabled = !!process.env.DATABASE_URL
/** A role with BYPASSRLS on the same database, as whoever installs an application creates. */
const copies = enabled && !!process.env.FELLOW_BACKUP_DATABASE_URL

const OPERATIONS = `{ backup: { every: '24h', keep: '30d' }, alerts: { to: ['ops@x.test'], when: { backupOlderThan: '26h', queueWaiting: '15m', errorRate: 0.02 } }, budget: { ai: { perTenantMonthlyUsd: 200 } } }`
const appFile = (operations: string, boot = 'configureNotifications({ mail: memoryChannel() })') =>
  writeFileSync(join(app, 'app.ts'), `import { configureNotifications, defineApp, memoryChannel, smtpChannel } from '@fellowframework/core'\nvoid [configureNotifications, memoryChannel, smtpChannel]\nexport default defineApp({\n  operations: ${operations},\n  boot() {\n    ${boot}\n  },\n})\n`)

function start(args: string[], env: Record<string, string | undefined> = {}) {
  return Bun.spawn(['bun', '--no-env-file', bin, ...args, '--cwd', app], { stdout: 'pipe', stderr: 'pipe', env: { ...process.env, FELLOW_NO_LOG: '1', ...env } })
}
async function fellow(args: string[], env: Record<string, string | undefined> = {}) {
  const child = start([...args, '--json'], env)
  const [stdout, stderr] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()])
  const exitCode = await child.exited
  return { exitCode, stderr, result: JSON.parse(stdout) as { ok: boolean; data: any; diagnostics: { id: string; severity: string; message: string; suggestion?: string; line?: number }[] } }
}
/** A PATH with these scripts in front of the real tools, or with nothing else besides Bun. */
function pathWith(scripts: Record<string, string>, only = false): string {
  const directory = mkdtempSync(join(app, 'tools-'))
  for (const [name, script] of Object.entries(scripts)) writeFileSync(join(directory, name), `#!/bin/sh\n${script}\n`, { mode: 0o755 })
  if (only) symlinkSync(process.execPath, join(directory, 'bun'))
  return only ? directory : `${directory}:${process.env.PATH}`
}
/** No server is there. */
const NOWHERE = 'postgres://city:x@127.0.0.1:1/none'
/** What a person does with `fellow approve backup.restore`. */
const approveRestore = (file: string, database = NOWHERE) => recordApproval(app, { action: 'backup.restore', target: file, digest: restoreDigest(app, file, database)!, approvedBy: 'test', approvedAt: new Date().toISOString() })
const ids = (diagnostics: { id: string }[]) => diagnostics.map((diagnostic) => diagnostic.id).filter((id) => id.startsWith('FW-OPS'))

beforeAll(() => {
  mkdirSync(join(app, 'modules/notes/jobs'), { recursive: true })
  symlinkSync(join(import.meta.dir, '../../../examples/records/node_modules'), join(app, 'node_modules'), 'dir')
  writeFileSync(join(app, 'package.json'), '{"name":"city-notes","version":"1.2.0","description":"Notes of the city","type":"module"}')
  writeFileSync(join(app, 'modules/notes/module.ts'), "import { defineModule } from '@fellowframework/core'\nexport default defineModule({ id: 'notes', name: 'Notes', version: '0.1.0', fellow: '^1.0.0-alpha.0' })\n")
  writeFileSync(join(app, 'modules/notes/jobs/ring.ts'), "import { defineJob, z } from '@fellowframework/core'\nexport default defineJob({ name: 'notes.ring', queue: 'declared-ring', payload: z.object({}), handler: () => undefined })\n")
})
beforeEach(() => {
  appFile(OPERATIONS)
  writeFileSync(join(app, '.env.example'), 'FELLOW_BACKUP_DATABASE_URL=\n')
})
afterAll(() => rmSync(app, { recursive: true, force: true }))

describe('fellow check', () => {
  const check = (env = {}) => fellow(['check', '--no-types'], { DATABASE_URL: undefined, ...env })

  test('accepts what can be followed', async () => {
    const { result } = await check()
    expect(ids(result.diagnostics)).toEqual([])
  })

  test('FW-OPS-001: refuses what the boot refuses, where it is written', async () => {
    appFile("{ backup: { every: '24h', keep: '1h' }, alerts: { to: ['ops'], when: {} } }")
    const { exitCode, result } = await check()
    expect(exitCode).toBe(1)
    expect(ids(result.diagnostics)).toEqual(['FW-OPS-001'])
    expect(result.diagnostics.find((diagnostic) => diagnostic.id === 'FW-OPS-001')).toMatchObject({ severity: 'error', line: 4, message: expect.stringContaining('operations.alerts.to.0: must be an e-mail address') })
  })

  test('FW-OPS-002: alerts that no channel sends, wherever the channel is configured', async () => {
    appFile(OPERATIONS, '')
    expect(ids((await check()).result.diagnostics)).toEqual(['FW-OPS-002'])
    mkdirSync(join(app, 'lib'), { recursive: true })
    writeFileSync(join(app, 'lib/mail.ts'), "import { configureNotifications, smtpChannel } from '@fellowframework/core'\nexport const mail = () => configureNotifications({ mail: smtpChannel({ url: 'smtp://x', from: 'a@x.test' }) })\n")
    expect(ids((await check()).result.diagnostics)).toEqual([])
    rmSync(join(app, 'lib'), { recursive: true })
    appFile("{ backup: { every: '24h', keep: '30d' } }", '')
    expect(ids((await check()).result.diagnostics)).toEqual([])
  })

  test('FW-OPS-003: a backup whose credential nobody is told to set', async () => {
    writeFileSync(join(app, '.env.example'), 'DATABASE_URL=\n')
    expect(ids((await check()).result.diagnostics)).toEqual(['FW-OPS-003'])
    rmSync(join(app, '.env.example'))
    const { exitCode, result } = await check()
    expect(ids(result.diagnostics)).toEqual(['FW-OPS-003'])
    expect(exitCode).toBe(0) // a warning
    appFile("{ budget: { ai: { perTenantMonthlyUsd: 10 } } }")
    expect(ids((await check()).result.diagnostics)).toEqual([])
  })

  test('an app.ts that cannot be loaded here is not verified, and is not accused', async () => {
    writeFileSync(join(app, 'app.ts'), `import { defineApp } from '@fellowframework/core'\nif (!process.env.CITY) throw new Error('CITY is not set')\nexport default defineApp({ operations: ${OPERATIONS} })\n`)
    const { result } = await check()
    expect(ids(result.diagnostics)).toEqual([])
    expect(result.data.system.notVerified).toContainEqual({ rules: ['FW-OPS-001', 'FW-OPS-002', 'FW-OPS-003'], reason: 'app.ts could not be loaded (CITY is not set)' })
    // One that never speaks of operations is not loaded at all.
    writeFileSync(join(app, 'app.ts'), "import { defineApp } from '@fellowframework/core'\nif (!process.env.CITY) throw new Error('CITY is not set')\nexport default defineApp({})\n")
    expect((await check()).result.data.system.notVerified.flatMap((entry: { rules: string[] }) => entry.rules)).not.toContain('FW-OPS-001')
  })
})

test('fellow intel has what the application declares', async () => {
  const { result } = await fellow(['intel'], { DATABASE_URL: undefined })
  expect(result.data.operations).toMatchObject({ backup: { every: '24h', keep: '30d' }, budget: { ai: { perTenantMonthlyUsd: 200 } } })
})

describe('the operations sheet', () => {
  const sheet: OperationsSheet = {
    application: { name: 'city-notes', version: '1.2.0', description: 'Notes of the city' },
    fellow: '1.0.0',
    generatedAt: '2027-03-13T12:00:00.000Z',
    modules: [{ id: 'notes', name: 'Notes', version: '0.1.0' }],
    declared: { backup: { every: '24h', keep: '1d' }, alerts: { to: ['ops@x.test'], when: { backupOlderThan: '26h', queueWaiting: '1m', errorRate: 0.025 } }, budget: { ai: { perTenantMonthlyUsd: 1200.5 } } },
    notDeclared: [],
    mailChannel: true,
    production: true,
    schedules: [{ name: 'fellow.retention', cron: '0 3 * * *', next: '2027-03-14T03:00:00.000Z' }],
    retention: { data: [{ module: 'notes', table: 'notes_drafts', days: 90, description: 'Drafts | left behind' }], auditDays: null, operationsDays: 30 },
    seen: {
      postgresql: '19.0',
      isolation: { tables: 3, unprotected: [] },
      worker: { silentSeconds: 12, watchedSeconds: 40 },
      alerts: [],
      backup: {
        last: { file: 'a.dump', bytes: 1_572_864, sha256: 'abc123', startedAt: new Date('2027-03-13T03:00:00Z'), verifiedAt: new Date('2027-03-13T03:01:00Z'), error: null },
        kept: 30,
        attempt: null,
        dueAt: new Date('2027-03-14T02:30:00Z'),
        lateAt: new Date('2027-03-14T05:00:00Z'),
      },
    },
    notRead: null,
  }

  test('says in each language what is declared and what was seen', () => {
    const en = renderSheet(sheet, 'en')
    expect(en).toStartWith('# Operations sheet: city-notes 1.2.0\n\nNotes of the city\n\n')
    expect(en).toContain('| A complete copy every 24 hours, kept for 1 day. | The newest verified copy is from 2027-03-13 03:00 UTC (1.5 MiB, SHA-256 `abc123`). Verified copies kept: 30. |')
    expect(en).toContain('- there is no verified copy of the database from the last 26 hours;\n- a job has been ready for more than 1 minute;\n- more than 2.5% of the requests of the last 15 minutes failed on the server.')
    expect(en).toContain('up to US$ 1,200.5 per tenant')
    expect(en).toContain('| Drafts \\| left behind (`notes_drafts`) | 90 days |')
    expect(en).toContain('| Audit trail | never |')
    expect(en).toContain('Last sign of life 12 seconds before this sheet.')
    expect(en).toContain('A worker last looked at these conditions 40 seconds before this sheet.')
    expect(en).not.toContain('Not declared')
    const pt = renderSheet(sheet, 'pt-BR')
    expect(pt).toStartWith('# Ficha de operação: city-notes 1.2.0')
    expect(pt).toContain('| Uma cópia completa a cada 24 horas, guardada por 1 dia. | A cópia conferida mais nova é de 2027-03-13 03:00 UTC (1,5 MiB, SHA-256 `abc123`). Cópias conferidas guardadas: 30. |')
    expect(pt).toContain('mais de 2,5% das requisições')
    expect(pt).toContain('até US$ 1.200,5 por órgão')
    expect(pt).toContain('Um trabalhador conferiu essas condições pela última vez 40 segundos antes desta ficha.')
    expect([300, 10_800, 90_000].map((silentSeconds) => /Último sinal [^.]+/.exec(renderSheet({ ...sheet, seen: { ...sheet.seen!, worker: { silentSeconds, watchedSeconds: null } } }, 'pt-BR'))![0])).toEqual(['Último sinal 5 minutos antes desta ficha', 'Último sinal 3 horas antes desta ficha', 'Último sinal 25 horas antes desta ficha'])
    // The same sections, in the same order.
    expect(pt.match(/^## /gm)).toHaveLength(en.match(/^## /gm)!.length)
  })

  test('does not hide what is late, open, unprotected, unread or not declared', () => {
    const { backup } = sheet.seen!
    const bad = renderSheet(
      {
        ...sheet,
        mailChannel: false,
        production: false,
        seen: {
          ...sheet.seen!,
          isolation: { tables: 2, unprotected: ['notes_files'] },
          worker: { silentSeconds: null, watchedSeconds: null },
          alerts: [{ name: 'queue:mail', title: 'Queue "mail" is waiting', detail: '', startedAt: new Date('2027-03-13T10:00:00Z'), seenAt: new Date('2027-03-13T11:59:00Z'), notifiedAt: null }],
          backup: { ...backup!, lateAt: new Date('2027-03-13T11:00:00Z'), attempt: { ...backup!.last!, verifiedAt: null, error: 'pg_dump failed: no space' } },
        },
      },
      'en',
    )
    expect(bad).toContain('**IT IS LATE.** The newest verified copy')
    expect(bad).toContain('failed: pg_dump failed: no space')
    expect(bad).toContain('Open now: Queue "mail" is waiting (since 2027-03-13 10:00 UTC, last seen 2027-03-13 11:59 UTC).')
    expect(bad).toContain('**The application has no mail channel configured here')
    expect(bad).toContain('**This installation is not in production')
    expect(bad).toContain('**Not isolated: notes_files.**')
    expect(bad).toContain('It never ran on this database.')
    expect(renderSheet({ ...sheet, seen: { ...sheet.seen!, worker: { silentSeconds: 5, watchedSeconds: null } } }, 'en')).toContain('**No worker has looked at these conditions yet: nobody would be told.**')
    const nothing = renderSheet({ ...sheet, declared: {}, notDeclared: ['backup', 'alerts', 'budget'], seen: null, notRead: 'DATABASE_URL is not set', retention: { data: [], auditDays: null, operationsDays: null } }, 'pt-BR')
    expect(nothing).toContain('**O banco de dados não foi lido (DATABASE_URL is not set)')
    expect(nothing).toContain('- Alertas: ninguém é avisado quando algo para.')
    expect(nothing).not.toContain('## Cópia de segurança')
    expect(nothing).toContain('| Tarefas e fluxos encerrados, e eventos entregues | nunca |')
  })

  test('the command writes it, and refuses a language it does not have', async () => {
    const child = start(['ops:sheet', '--language', 'pt-BR'], { DATABASE_URL: undefined })
    const text = await new Response(child.stdout).text()
    expect(await child.exited).toBe(0)
    expect(text).toStartWith('# Ficha de operação: city-notes 1.2.0')
    expect((await fellow(['ops:sheet'], { DATABASE_URL: undefined })).result.data).toMatchObject({ application: { name: 'city-notes' }, seen: null, notRead: 'DATABASE_URL is not set', mailChannel: true })
    expect((await fellow(['ops:sheet', '--language', 'fr'])).exitCode).toBe(2)
  })
})

test('the password goes to pg_dump in the environment, and in no argument', async () => {
  const PATH = pathWith({ pg_dump: `echo "$PGPASSWORD in the environment, and $@" >&2\nexit 1` })
  const { exitCode, result } = await fellow(['backup', '--out', join(app, 'backups')], { DATABASE_URL: undefined, FELLOW_BACKUP_DATABASE_URL: 'postgres://copies:p%40ss%2Fword@127.0.0.1:1/none', PATH })
  expect(exitCode).toBe(1)
  expect(result.diagnostics[0]!.message).toMatch(/^pg_dump failed: p@ss\/word in the environment, and --format=custom .* postgres:\/\/copies@127\.0\.0\.1:1\/none$/)
})

test('restore creates the extensions that are missing, and touches neither the others nor the tables that are theirs', async () => {
  const listing = {
    '; Archive created at 2027-03-13': 'own',
    '2; 3079 10 EXTENSION - postgis ': 'extension',
    '90; 0 0 COMMENT - EXTENSION postgis ': null,
    '14; 1259 11 TABLE public notes_drafts city': 'own',
    '15; 1259 12 SEQUENCE public notes_drafts_id_seq city': 'own',
    '16; 0 0 SEQUENCE OWNED BY public notes_drafts_id_seq city': 'own',
    '91; 0 11 TABLE DATA public notes_drafts city': 'own',
    '92; 0 13 TABLE DATA public spatial_ref_sys postgres': 'theirs',
    '93; 0 0 SEQUENCE SET public notes_drafts_id_seq city': 'own',
    '94; 0 0 SEQUENCE SET cron jobid_seq postgres': null,
    '70; 2606 14 CONSTRAINT public notes_drafts notes_drafts_pkey city': 'own',
  }
  const lines = (part: string) => Object.entries(listing).flatMap(([line, goes]) => (goes === part ? [line] : []))
  const file = 'by-hand.dump'
  const calls = join(app, 'by-hand.calls')
  writeFileSync(join(app, file), Object.keys(listing).join('\n'))
  const temporary = mkdtempSync(join(app, 'tmp-'))
  const restore = (list: string, end = '', theirs = ':') => {
    writeFileSync(calls, '')
    approveRestore(file)
    const PATH = pathWith({ pg_restore: `if [ "$1" = --list ]; then ${list}; fi
if [ "$1" = --data-only ]; then cat "\${2#--use-list=}" > ${calls}.theirs; ${theirs}; exit; fi
for argument; do case "$argument" in --use-list=*|--dbname) ;; --*) printf '%s ' "$argument";; esac; done >> ${calls}
for argument; do case "$argument" in --use-list=*) echo; cat "\${argument#--use-list=}"; echo;; esac; done >> ${calls}
${end}` })
    return fellow(['restore', file], { DATABASE_URL: NOWHERE, PATH, TMPDIR: temporary })
  }
  const { exitCode, result } = await restore('exec cat "$2"')
  expect([exitCode, result.diagnostics]).toEqual([0, []])
  expect(readFileSync(calls, 'utf8').trimEnd().split('\n')).toEqual(['--no-owner --single-transaction ', ...lines('extension'), '--clean --if-exists --no-owner --single-transaction ', ...lines('own')])
  expect(readdirSync(temporary)).toEqual([])

  // Rows somebody added to a table of an extension are said, and only when there are some.
  expect(readFileSync(`${calls}.theirs`, 'utf8').split('\n')).toEqual(lines('theirs'))
  const copied = (rows: string) => restore('exec cat "$2"', '', `printf 'SET x = 0;\\n\\nCOPY public.spatial_ref_sys (srid, srtext) FROM stdin;\\n${rows}\\\\.\\n'`)
  expect((await copied('')).result.diagnostics).toEqual([])
  const added = await copied('990001\\tcity\\n')
  expect([added.exitCode, added.result.data.leftOut]).toEqual([0, ['public.spatial_ref_sys']])
  expect(added.result.diagnostics).toMatchObject([{ severity: 'warning', message: 'The copy also has rows of tables that belong to extensions, and they were left out: public.spatial_ref_sys.' }])

  // One that this role may not create: it stops there, before anything is replaced.
  const refused = await restore('exec cat "$2"', `echo 'ERROR: permission denied to create extension "postgis"' >&2; exit 1`)
  expect(refused.exitCode).toBe(1)
  expect(refused.result.diagnostics).toMatchObject([{ message: 'The restore failed, and no data was changed: ERROR: permission denied to create extension "postgis"', suggestion: expect.stringContaining('install the extensions') }])
  expect(readFileSync(calls, 'utf8')).not.toContain('--clean')

  const unreadable = await restore(`echo 'pg_restore: error: input file does not appear to be a valid archive' >&2; exit 1`)
  expect([unreadable.exitCode, unreadable.result.diagnostics[0]!.message]).toEqual([1, 'pg_restore cannot read the archive: pg_restore: error: input file does not appear to be a valid archive'])
  expect(readFileSync(calls, 'utf8')).toBe('')
})

test('a copy of the schema alone would leave the database without its rows, and is refused', async () => {
  const file = 'schema-only.dump'
  writeFileSync(join(app, file), '; Archive\n14; 1259 11 TABLE public notes_drafts city\n15; 1259 12 SEQUENCE public notes_drafts_id_seq city')
  approveRestore(file)
  const { exitCode, result } = await fellow(['restore', file], { DATABASE_URL: NOWHERE, PATH: pathWith({ pg_restore: `[ "$1" = --list ] && exec cat "$2"\necho ran >> ${join(app, 'schema-only.ran')}` }) })
  expect([exitCode, result.diagnostics[0]!.message]).toEqual([1, 'The copy has the tables without their rows: restoring it would empty the database.'])
  expect(existsSync(join(app, 'schema-only.ran'))).toBe(false)
  // One without tables has no rows to lose.
  writeFileSync(join(app, file), '30; 1255 10 FUNCTION public fold(text) city')
  approveRestore(file)
  expect((await fellow(['restore', file], { DATABASE_URL: NOWHERE, PATH: pathWith({ pg_restore: '[ "$1" = --list ] && exec cat "$2"\nexit 0' }) })).exitCode).toBe(0)
})

test('an approval to restore is for one copy, one database and one time', async () => {
  const file = 'approved.dump'
  writeFileSync(join(app, file), '14; 1259 11 TABLE public notes_drafts city\n91; 0 11 TABLE DATA public notes_drafts city')
  const PATH = pathWith({ pg_restore: '[ "$1" = --list ] && exec cat "$2"\nexit 0' })
  const restore = async (url: string) => {
    const { exitCode, result } = await fellow(['restore', file], { DATABASE_URL: url, PATH })
    return [exitCode, result.diagnostics[0]?.id ?? result.data.database]
  }
  const staging = 'postgres://city:x@staging.test/records'
  expect(await restore(NOWHERE)).toEqual([1, 'FW-APPROVAL-001'])
  // The credential of the copies never says where to write.
  const nowhere = await fellow(['restore', file], { DATABASE_URL: undefined, FELLOW_BACKUP_DATABASE_URL: staging, PATH })
  expect([nowhere.exitCode, nowhere.result.diagnostics[0]!.message]).toEqual([3, 'DATABASE_URL is not set.'])
  approveRestore(file, staging)
  // The address of the user and the password do not matter: the database does.
  expect(await restore(NOWHERE)).toEqual([1, 'FW-APPROVAL-001'])
  expect(await restore('postgres://other:y@staging.test:5432/records')).toEqual([0, '"records" at staging.test:5432'])
  expect(await restore(staging)).toEqual([1, 'FW-APPROVAL-001'])
  // Nor does it stay for a file that changed.
  approveRestore(file, staging)
  appendFileSync(join(app, file), '\n')
  expect(await restore(staging)).toEqual([1, 'FW-APPROVAL-001'])
  // It is asked for with the name of what will be replaced.
  const asked = (await fellow(['restore', file], { DATABASE_URL: staging, PATH })).result.diagnostics[0]!
  expect(asked.message).toStartWith(`Restoring "${file}" replaces the data of the database "records" at staging.test:5432 and needs a human approval`)
  expect(asked.message + asked.suggestion).not.toContain('city:x')
})

test('approve says which database, and when it cannot record the answer it does not ask', async () => {
  const file = 'to-approve.dump'
  writeFileSync(join(app, file), 'archive')
  const approve = async (env: Record<string, string | undefined>, target = file) => {
    let output = ''
    const child = Bun.spawn(['bun', '--no-env-file', bin, 'approve', 'backup.restore', target, '--cwd', app], {
      env: { ...process.env, FELLOW_NO_LOG: '1', ...env },
      terminal: {
        cols: 200,
        rows: 30,
        data(terminal, data) {
          const asked = output.includes('[y/N]')
          output += Buffer.from(data).toString('utf8')
          if (!asked && output.includes('[y/N]')) terminal.write('y\n')
        },
      },
    })
    const exitCode = await child.exited
    child.terminal?.close()
    return { exitCode, output }
  }
  const answered = await approve({ DATABASE_URL: NOWHERE }, `./${file}`)
  expect(answered.output).toContain('replace the data of the database "none" at 127.0.0.1:1 with this copy')
  expect(answered.exitCode).toBe(0)
  expect(readApprovals(app).filter((approval) => approval.target === file)).toMatchObject([{ action: 'backup.restore', digest: restoreDigest(app, file, NOWHERE) }])

  expect((await approve({ DATABASE_URL: undefined })).output).toContain('an approval to restore is for one database')
  const [kept, aside] = [join(app, '.fellow'), join(app, '.fellow-aside')]
  renameSync(kept, aside)
  writeFileSync(kept, 'a file where the directory should be')
  try {
    const refused = await approve({ DATABASE_URL: NOWHERE })
    expect(refused.exitCode).toBe(3)
    expect(refused.output).toContain('The approval could not be recorded in .fellow/approvals.json')
    expect(refused.output).not.toContain('[y/N]')
  } finally {
    rmSync(kept)
    renameSync(aside, kept)
  }
  // As in an image where it belongs to another user. Root writes anywhere.
  if (process.getuid!() === 0) return
  chmodSync(join(kept, 'approvals.json'), 0o444)
  const refused = await approve({ DATABASE_URL: NOWHERE })
  chmodSync(join(kept, 'approvals.json'), 0o644)
  expect([refused.exitCode, refused.output.includes('[y/N]')]).toEqual([3, false])
}, 30_000)

test('the digest of a file read in pieces is the one of the whole file', () => {
  const content = Buffer.alloc(9 * 1024 * 1024 + 7, 'city notes ')
  writeFileSync(join(app, 'large.dump'), content)
  expect(fileDigest(app, 'large.dump')).toBe(hashContent(content))
  expect(fileDigest(app, 'missing.dump')).toBeNull()
})

test('client tools newer than the server restore too: psql does it, without the setting that server does not have', async () => {
  const file = 'newer-tools.dump'
  const [script, received] = [join(app, 'newer-tools.sql'), join(app, 'newer-tools.received')]
  writeFileSync(join(app, file), 'archive')
  const setting = 'SET transaction_timeout = 0;\n'
  const [before, after] = ['BEGIN;\nSET lock_timeout = 0;\n', `SET row_security = off;\nCOPY public.notes_drafts (body) FROM stdin;\n${setting}ção\n${'draft\n'.repeat(50_000)}\\.\nCOMMIT;\n`]
  writeFileSync(script, `${before}${setting}${after}`)
  const pg_restore = `case "$*" in --list*) echo '14; 1259 11 TABLE public notes_drafts city'; echo '91; 0 11 TABLE DATA public notes_drafts city'; exit;; *--dbname*) echo 'pg_restore: error: could not execute query: ERREUR:  paramètre de configuration « transaction_timeout » non reconnu' >&2; exit 1;; esac`
  const restore = (psql: string, write = `cat ${script}`) => {
    approveRestore(file)
    return fellow(['restore', file], { DATABASE_URL: 'postgres://city:secret@127.0.0.1:1/none', PATH: pathWith({ pg_restore: `${pg_restore}\n${write}`, psql }) })
  }

  const { exitCode, result } = await restore(`echo "$PGPASSWORD $*" > ${received}.how; cat > ${received}`)
  expect([exitCode, result.diagnostics]).toEqual([0, []])
  expect(readFileSync(`${received}.how`, 'utf8')).toBe('secret --no-psqlrc --quiet --set=ON_ERROR_STOP=1 --dbname postgres://city@127.0.0.1:1/none\n')
  // Only the first: a row that says the same is data.
  expect(readFileSync(received, 'utf8') === `${before}${after}`).toBe(true)
  // It may come cut in two, and may not be there.
  for (const write of ["printf 'BEGIN;\\nSET transaction_'; sleep 0.1; printf 'timeout = 0;\\nEND;\\n'", "printf 'BEGIN;\\nEND;\\n'"]) {
    expect((await restore(`cat > ${received}`, write)).exitCode).toBe(0)
    expect(readFileSync(received, 'utf8')).toBe('BEGIN;\nEND;\n')
  }

  const refused = await restore(`echo 'WARNING:  no privileges were granted for "public"' >&2; echo 'ERROR:  must be owner of table notes_drafts' >&2; exit 3`)
  expect(refused.exitCode).toBe(1)
  expect(refused.result.diagnostics).toMatchObject([{ message: 'The restore failed, and no data was changed: ERROR:  must be owner of table notes_drafts', suggestion: expect.stringContaining('`fellow migrate`') }])

  // psql ends well when the archive stops half way, before COMMIT.
  const half = await restore('cat > /dev/null', `cat ${script}; echo 'pg_restore: error: could not read from input file: end of file' >&2; exit 1`)
  expect([half.exitCode, half.result.diagnostics[0]!.message]).toEqual([1, 'The restore failed, and no data was changed: pg_restore: error: could not read from input file: end of file'])

  // Without psql it says so, and does not wait for whoever goes on writing.
  approveRestore(file)
  const alone = await fellow(['restore', file], { DATABASE_URL: NOWHERE, PATH: pathWith({ pg_restore: `${pg_restore}\nwhile :; do echo draft; done` }, true) })
  expect([alone.exitCode, alone.result.diagnostics[0]!.suggestion]).toEqual([3, 'Install the PostgreSQL client tools (pg_dump, pg_restore, psql).'])
}, 30_000)

test('says which client tools are missing or too old', async () => {
  const file = 'other-tools.dump'
  writeFileSync(join(app, file), 'archive')
  approveRestore(file)
  const env = (scripts: Record<string, string>, only = false) => ({ DATABASE_URL: NOWHERE, FELLOW_BACKUP_DATABASE_URL: 'postgres://copies:x@127.0.0.1:1/none', LC_ALL: 'pt_BR.UTF-8', PATH: pathWith(scripts, only) })
  const suggestion = async (command: string[], scripts: Record<string, string>, only = false) => (await fellow(command, env(scripts, only))).result.diagnostics.find((diagnostic) => diagnostic.severity === 'error')!.suggestion
  for (const command of [['restore', file], ['backup:verify', file]]) {
    expect(await suggestion(command, {}, true)).toBe('Install the PostgreSQL client tools (pg_dump, pg_restore, psql).')
    expect(await suggestion(command, { pg_restore: `[ "$LC_ALL" = C ] && echo 'pg_restore: error: unsupported version (1.16) in file header' >&2; exit 1` })).toBe('Newer client tools made it: use those here, or newer ones.')
    expect(await suggestion(command, { pg_restore: "echo 'pg_restore: error: input file is too short' >&2; exit 1" })).toBe('Use another backup.')
  }
  const backup = ['backup', '--schema-only', '--out', join(app, 'too-old')]
  const none = await fellow(backup, env({}, true))
  expect([none.exitCode, none.result.diagnostics[0]!.suggestion]).toEqual([3, 'Install the PostgreSQL client tools (pg_dump, pg_restore, psql).'])
  expect(await suggestion(backup, { pg_dump: "echo 'pg_dump: error: aborting because of server version mismatch' >&2; exit 1" })).toContain('older than the server')
  expect(await suggestion(backup, { pg_dump: "echo 'pg_dump: error: connection to server failed' >&2; exit 1" })).toBe('Check the role and the connection string.')
}, 30_000)

test('a copy that failed leaves no file, and one that worked is for its owner only', async () => {
  const directory = join(app, 'plain')
  const write = 'for argument; do [ "$before" = --file ] && echo rows > "$argument"; before=$argument; done'
  const backup = (end: string) => fellow(['backup', '--schema-only', '--out', directory], { DATABASE_URL: NOWHERE, PATH: pathWith({ pg_dump: `${write}\n${end}` }) })
  expect((await backup("echo 'pg_dump: error: no space left' >&2; exit 1")).exitCode).toBe(1)
  expect(readdirSync(directory)).toEqual([])
  const { exitCode, result } = await backup('exit 0')
  expect(exitCode).toBe(0)
  expect(readdirSync(directory).sort()).toEqual([result.data.file, `${result.data.file}.json`])
  expect(statSync(join(directory, result.data.file)).mode & 0o777).toBe(0o600)
  // Nobody asked for this one to be deleted in time.
  expect(JSON.parse(readFileSync(join(directory, `${result.data.file}.json`), 'utf8'))).not.toHaveProperty('due')
})

describe.skipIf(!enabled)('with a database', () => {
  let sql: SQL
  const out = join(app, 'backups')
  const rows = async (): Promise<{ file: string; bytes: number | null; verified: boolean; removed: boolean; finished: boolean; error: string | null }[]> => [
    ...(await sql`select file, bytes::int as bytes, verified_at is not null as verified, removed_at is not null as removed, finished_at is not null as finished, error from fellow_backups order by id`),
  ]
  const clean = async () => {
    await sql`delete from fellow_backups`
    await sql`delete from fellow_alerts`
    await sql`delete from fellow_workers`
    await sql`delete from fellow_jobs where queue = 'declared-ring'`
    rmSync(out, { recursive: true, force: true })
  }
  const insert = (file: string, hoursAgo: number, verified = true) => sql`
    insert into fellow_backups (file, bytes, started_at, finished_at, verified_at) select ${file}, 4, at, case when ${verified} then at end, case when ${verified} then at end from (select now() - make_interval(secs => ${hoursAgo * 3600}) as at) as t`
  /** The name of a copy that --due made. */
  const named = (hoursAgo: number) => `fellow-${new Date(Date.now() - hoursAgo * 3_600_000).toISOString().replace(/[:.]/g, '-')}.dump`
  /** A copy as --due leaves it: the file, its manifest and its record. */
  const leave = async (hoursAgo: number, manifest: Record<string, unknown> = {}) => {
    const file = named(hoursAgo)
    mkdirSync(out, { recursive: true })
    writeFileSync(join(out, file), 'dump')
    writeFileSync(join(out, `${file}.json`), JSON.stringify({ file, bytes: 4, sha256: 'abc', schemaOnly: false, due: true, ...manifest }))
    await insert(file, hoursAgo)
    return file
  }
  const watchedAt = (secondsAgo: number) => sql`insert into fellow_workers (id, host, queues, watched_at) values ('seen', 'x', '{}', now() - make_interval(secs => ${secondsAgo})) on conflict (id) do update set watched_at = excluded.watched_at`

  beforeAll(async () => {
    sql = new SQL(process.env.DATABASE_URL!, { max: 2 })
    await clean()
  })
  beforeEach(clean)
  afterAll(async () => {
    await clean()
    await sql.close()
  })

  test('doctor fails when the copy is late, and when the alerts would not be sent', async () => {
    const production = { NODE_ENV: 'production' }
    const checks = async (env = {}) => Object.fromEntries(((await fellow(['doctor'], { ...production, ...env })).result.data.checks as { name: string; status: string; message: string }[]).map((check) => [check.name, `${check.status}: ${check.message}`]))
    await insert('a.dump', 5)
    await watchedAt(50)
    expect(await checks()).toMatchObject({ backup: expect.stringContaining('ok: The newest verified copy is from'), alerts: 'ok: None open; sent to ops@x.test.' })
    await insert('b.dump', 1, false)
    await sql`update fellow_backups set finished_at = now(), error = 'pg_dump failed: no space' where file = 'b.dump'`
    expect((await checks()).backup).toMatch(/^warn: .*failed: pg_dump failed: no space$/)
    await sql`update fellow_backups set started_at = now() - interval '27 hours' where file = 'a.dump'`
    appFile(OPERATIONS, "if (process.env.SMTP_URL) configureNotifications({ mail: smtpChannel({ url: process.env.SMTP_URL, from: 'a@x.test' }) })")
    expect((await fellow(['doctor'], production)).exitCode).not.toBe(0)
    expect(await checks()).toMatchObject({ backup: expect.stringContaining('fail: The newest verified copy'), alerts: 'fail: Alerts for ops@x.test would not be sent: the mail channel is not configured.' })
    // An application whose worker does not look at them says so: a deploy may be about to start its first one.
    appFile(OPERATIONS)
    await sql`update fellow_workers set watched_at = null`
    expect((await checks()).alerts).toBe('warn: No worker has looked at the conditions yet: nobody would be told.')
    await watchedAt(4 * 3600)
    await sql`insert into fellow_alerts (name, title, detail, action, pending) values ('queue:mail', 'Queue "mail" is waiting', '', '', '{}')`
    expect((await checks()).alerts).toMatch(/^fail: No worker looks at the conditions since \S+ \S+ UTC: nobody would be told\. 1 open: Queue "mail" is waiting/)
    // Nobody copies the database of a developer.
    expect((await checks({ NODE_ENV: 'development' })).alerts).toStartWith('warn: 1 open')
    appFile(OPERATIONS, '')
    expect(await checks({ NODE_ENV: 'development' })).toMatchObject({ backup: expect.stringContaining('warn: '), alerts: expect.stringContaining('warn: Alerts for') })
    appFile('{}', '')
    expect(Object.keys(await checks())).not.toContain('backup')
  })

  test('fellow work --once leaves a sign of life, in one row', async () => {
    const last = async () => [...(await sql`select queues, stopped_at is not null as stopped, extract(epoch from now() - heartbeat_at)::int as age from fellow_workers where id = 'once'`)]
    await sql`delete from fellow_workers where id = 'once'`
    expect((await fellow(['work', '--once', '--queue', 'declared-ring'])).exitCode).toBe(0)
    expect(await last()).toEqual([{ queues: ['declared-ring'], stopped: true, age: expect.any(Number) }])
    await sql`update fellow_workers set heartbeat_at = now() - interval '50 minutes' where id = 'once'`
    expect((await fellow(['work', '--once', '--queue', 'declared-ring', '--no-scheduler'])).exitCode).toBe(0)
    expect(await last()).toEqual([{ queues: ['declared-ring'], stopped: true, age: expect.any(Number) }])
    expect((await last())[0].age).toBeLessThan(20)
    const { data } = (await fellow(['ops:sheet'])).result
    expect(data.seen.worker).toEqual({ silentSeconds: expect.any(Number), watchedSeconds: null })
    expect(data.seen.worker.silentSeconds).toBeLessThan(20)
    // In production it looks at the conditions too.
    await insert('a.dump', 5)
    expect((await fellow(['work', '--once', '--queue', 'declared-ring'], { NODE_ENV: 'production' })).exitCode).toBe(0)
    expect((await fellow(['ops:sheet'])).result.data.seen.worker.watchedSeconds).toBeLessThan(20)
  }, 30_000)

  test('the sheet counts as isolated only the tables that are', async () => {
    const isolation = async (): Promise<{ tables: number; unprotected: string[] }> => (await fellow(['ops:sheet'])).result.data.seen.isolation
    const before = await isolation()
    await sql`create table notes_open (tenant_id uuid not null)`
    try {
      expect(await isolation()).toEqual({ tables: before.tables, unprotected: [...before.unprotected, 'notes_open'].sort() })
    } finally {
      await sql`drop table notes_open`
    }
  })

  test('DATABASE_DIRECT_URL stands for DATABASE_URL only when both lead to the same database', async () => {
    const url = process.env.DATABASE_URL!
    const [same, other] = [new URL(url), new URL(url)]
    same.hostname = same.hostname === 'localhost' ? '127.0.0.1' : 'localhost'
    other.pathname = '/postgres'
    const file = 'direct.dump'
    const calls = join(app, 'direct.calls')
    writeFileSync(join(app, file), '14; 1259 11 TABLE public notes_drafts city\n91; 0 11 TABLE DATA public notes_drafts city')
    const PATH = pathWith({ pg_restore: `[ "$1" = --list ] && exec cat "$2"\necho "$*" >> ${calls}` })
    const restore = (direct: string) => {
      approveRestore(file, url)
      return fellow(['restore', file], { DATABASE_DIRECT_URL: direct, PATH })
    }
    const checked = async (direct: string) => ((await fellow(['doctor'], { DATABASE_DIRECT_URL: direct })).result.data.checks as { name: string; status: string }[]).find((check) => check.name === 'direct connection')?.status

    const refused = await restore(other.href)
    expect(refused.exitCode).toBe(3)
    expect(refused.result.diagnostics[0]!.message).toBe(`DATABASE_DIRECT_URL leads to "postgres" at ${other.host}, and DATABASE_URL to another database, "${same.pathname.slice(1)}" at ${other.host}.`)
    expect(existsSync(calls)).toBe(false)
    expect(await checked(other.href)).toBe('fail')
    // One that does not answer is not known to be the same.
    expect((await restore(NOWHERE)).result.diagnostics[0]!.message).toStartWith('DATABASE_DIRECT_URL could not be compared with DATABASE_URL: "none" at 127.0.0.1:1 did not answer')

    expect((await restore(same.href)).result.diagnostics).toEqual([])
    expect(readFileSync(calls, 'utf8')).toContain(same.host)
    expect(await checked(same.href)).toBe('ok')
    expect((await restore('')).exitCode).toBe(0)
    expect(readFileSync(calls, 'utf8')).toContain(other.host)
    expect(await checked('')).toBeUndefined()
  }, 30_000)

  test('the lock is asked for again when its connection ends, also after another process had it', async () => {
    const holder = async () => (await sql`select pid from pg_locks where locktype = 'advisory' and granted and objid = (hashtext('fellow_backups')::bigint & 4294967295)::oid`)[0]?.pid as number | undefined
    const lock = (await hold(20))!
    try {
      expect(await hold(20)).toBeNull()
      const first = await holder()
      await sql`select pg_terminate_backend(${first!})`
      let second: number | undefined
      while (!second || second === first) {
        await Bun.sleep(10)
        second = await holder()
      }

      // Now another process is there first.
      const other = new SQL(process.env.DATABASE_URL!, { max: 1 })
      const [{ pid }] = (await other`select pg_backend_pid() as pid`) as [{ pid: number }]
      const waiting = other`select pg_advisory_lock(hashtext('fellow_backups'))`.then(() => undefined)
      while ((await sql`select 1 from pg_locks where locktype = 'advisory' and not granted`).length === 0) await Bun.sleep(10)
      await sql`select pg_terminate_backend(${second})`
      await waiting
      await Bun.sleep(60)
      expect(await holder()).toBe(pid)
      await other.close()
      while (((await holder()) ?? pid) === pid) await Bun.sleep(10)
    } finally {
      await lock.release()
    }
    const after = await hold()
    expect(after).not.toBeNull()
    await after!.release()
  }, 30_000)

  test('an SMTP server that never answers holds neither the queue nor the worker', async () => {
    let connections = 0
    const silent = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { open: () => void connections++, data() {} } })
    appFile(OPERATIONS, `configureNotifications({ mail: smtpChannel({ url: 'smtp://127.0.0.1:${silent.port}', from: 'a@x.test' }) })`)
    await insert('a.dump', 27)
    const worker = start(['work', '--queue', 'declared-ring'], { NODE_ENV: 'production' })
    try {
      while (connections === 0) await Bun.sleep(50)
      const [job] = (await sql`insert into fellow_jobs (name, queue, payload) values ('notes.ring', 'declared-ring', '{}') returning id`) as { id: string }[]
      const started = performance.now()
      while ((await sql`select status from fellow_jobs where id = ${job!.id}`)[0].status !== 'completed') {
        if (performance.now() - started > 10_000) throw new Error('The job waited for the mail server.')
        await Bun.sleep(50)
      }
      expect((await sql`select pending, notified_at from fellow_alerts where name = 'backup'`)[0]).toEqual({ pending: ['ops@x.test'], notified_at: null })
      // It did look at the conditions, whatever became of the message.
      expect([...(await sql`select watched_at is not null as watched from fellow_workers`)]).toEqual([{ watched: true }])
    } finally {
      worker.kill('SIGTERM')
      expect(await worker.exited).toBe(0) // it leaves in seconds, with the message still on its way
      silent.stop(true)
    }
  }, 30_000)

  test('--due follows a declaration, and says what is missing', async () => {
    appFile("{ alerts: { to: ['ops@x.test'], when: { queueWaiting: '15m' } } }")
    expect(await fellow(['backup', '--due'])).toMatchObject({ exitCode: 2 })
    appFile("{ backup: { every: '24h', keep: '24h' } }")
    const invalid = await fellow(['backup', '--due'])
    expect([invalid.exitCode, ids(invalid.result.diagnostics)]).toEqual([1, ['FW-OPS-001']])
    appFile(OPERATIONS)
    expect((await fellow(['backup', '--due', '--schema-only'])).exitCode).toBe(2)
    // The application role cannot read the rows of every tenant.
    const refused = await fellow(['backup', '--due', '--out', out], { FELLOW_BACKUP_DATABASE_URL: undefined })
    expect([refused.exitCode, refused.result.diagnostics[0]!.id]).toEqual([3, 'FW-BACKUP-001'])
    const tried = await fellow(['backup', '--due', '--out', out], { FELLOW_BACKUP_DATABASE_URL: process.env.DATABASE_URL })
    expect(tried.exitCode).toBe(1)
    expect(tried.result.diagnostics[0]!.message).toContain('row-level security')
    expect(await rows()).toMatchObject([{ verified: false, finished: true, error: expect.stringContaining('row-level security') }])
    expect(readdirSync(out)).toEqual([])
  })

  describe.skipIf(!copies)('copies', () => {
    const due = (env = {}) => fellow(['backup', '--due', '--out', out], env)

    test('one is made when it is due, verified and recorded', async () => {
      const { exitCode, result } = await due()
      expect(result.diagnostics).toEqual([])
      expect(exitCode).toBe(0)
      expect(result.data).toMatchObject({ due: true, removed: [], kept: 1 })

      const file = join(out, result.data.file)
      expect(readdirSync(out).sort()).toEqual([result.data.file, `${result.data.file}.json`])
      expect(await rows()).toEqual([{ file: result.data.file, bytes: result.data.bytes, verified: true, removed: false, finished: true, error: null }])
      expect(JSON.parse(readFileSync(`${file}.json`, 'utf8'))).toMatchObject({ file: result.data.file, sha256: result.data.sha256, schemaOnly: false, due: true })
      expect((await fellow(['backup:verify', file])).exitCode).toBe(0)

      const again = await due()
      expect([again.exitCode, again.result.data.due]).toEqual([0, false])
      expect(await rows()).toHaveLength(1)
    }, 60_000)

    test('only old copies made by --due leave, after a newer one is verified', async () => {
      const files = (...names: string[]) => names.flatMap((name) => [name, `${name}.json`])
      const old = await leave(31 * 24)
      const recent = await leave(29 * 24)
      // Made by hand, with the date of one that --due would delete, and a file that has only its name.
      const byHand = await leave(33 * 24, { due: undefined })
      writeFileSync(join(out, 'photo.dump'), 'not a copy')
      await insert('photo.dump', 34 * 24)

      // The new one fails: nothing leaves.
      const failed = await due({ FELLOW_BACKUP_DATABASE_URL: 'postgres://nobody:x@127.0.0.1:1/none' })
      expect(failed.exitCode).toBe(1)
      expect(existsSync(join(out, old))).toBe(true)

      await sql`update fellow_backups set removed_at = null`
      const { exitCode, result } = await due()
      expect(result.data).toMatchObject({ removed: [old], lost: ['photo.dump'], kept: 2 })
      expect(exitCode).toBe(1) // the table spoke of a copy with a name that --due does not write
      expect(readdirSync(out).sort()).toEqual([...files(recent, byHand, result.data.file), 'photo.dump'].sort())
      expect(statSync(join(out, result.data.file)).mode & 0o777).toBe(0o600)
    }, 60_000)

    test('what the table says does not decide what is deleted: the application may write in it', async () => {
      const kept = [await leave(3 * 24), await leave(2 * 24)]
      const outside = named(31 * 24)
      writeFileSync(join(app, outside), 'not a copy')
      writeFileSync(join(app, `${outside}.json`), JSON.stringify({ due: true, bytes: 10 }))
      await sql`update fellow_backups set started_at = now() - interval '90 days', bytes = 1`
      await insert(`../${outside}`, 31 * 24)
      const { result } = await due()
      expect(result.data).toMatchObject({ removed: [], lost: [], kept: 3 })
      expect(readdirSync(out)).toEqual(expect.arrayContaining(kept))
      expect(existsSync(join(app, outside))).toBe(true)
      // The table was put right.
      expect([...(await sql`select file, bytes::int as bytes, round(extract(epoch from now() - started_at) / 86400)::int as days from fellow_backups where file = any(${sql.array(kept, 'text')}) order by id`)]).toEqual([
        { file: kept[0], bytes: 4, days: 3 },
        { file: kept[1], bytes: 4, days: 2 },
      ])
    }, 60_000)

    test('a database that was restored has the table of another day', async () => {
      const [gone, first, second] = [named(40 * 24), await leave(10 * 24), await leave(9 * 24)]
      // The table of ten days ago: one that was deleted in its time since then, the copy that was restored, as it was when
      // it was being made, and nothing about the one that came after.
      await insert(gone, 40 * 24)
      await sql`update fellow_backups set verified_at = null, finished_at = null, bytes = null, sha256 = null where file = ${first}`
      await sql`delete from fellow_backups where file = ${second}`
      const { exitCode, result } = await due()
      expect(result.data).toMatchObject({ due: true, removed: [], lost: [], kept: 2 })
      expect(exitCode).toBe(0)
      expect(await rows()).toMatchObject([{ file: first, bytes: 4, verified: true, finished: true, error: null }, { file: gone, removed: true }, { file: result.data.file, verified: true }])
      expect(existsSync(join(out, second))).toBe(true) // it has what the restored one does not
    }, 60_000)

    test('a good copy is never deleted because it could not be recorded', async () => {
      // The table goes away while the copy is being verified, and comes back.
      const [admin, away] = [`${Bun.which('psql')} --quiet --no-psqlrc ${process.env.DATABASE_URL} -c`, 'alter table fellow_backups rename to fellow_backups_away']
      const back = 'alter table fellow_backups_away rename to fellow_backups'
      const verifying = (then: string) => `${Bun.which('pg_restore')} "$@"; code=$?\ncase "$*" in *--table=fellow_backups*) ${then};; esac\nexit $code`
      const { exitCode, result } = await due({ PATH: pathWith({ pg_restore: verifying(`${admin} '${away}'; (sleep 2; ${admin} '${back}') > /dev/null 2>&1 &`) }) })
      expect(result.diagnostics).toEqual([])
      expect(exitCode).toBe(0)
      expect(await rows()).toEqual([{ file: result.data.file, bytes: result.data.bytes, verified: true, removed: false, finished: true, error: null }])

      // It was stopped before it could say so: the next one does.
      await sql`update fellow_backups set verified_at = null, finished_at = null, bytes = null, sha256 = null`
      const next = await due()
      expect([next.exitCode, next.result.data.due, next.result.data.last.file]).toEqual([0, false, result.data.file])
      expect(await rows()).toEqual([{ file: result.data.file, bytes: result.data.bytes, verified: true, removed: false, finished: true, error: null }])
    }, 60_000)

    test('an old copy that cannot be deleted is said, and tried again', async () => {
      // A directory in its place: rm refuses it.
      const old = await leave(31 * 24)
      rmSync(join(out, old))
      mkdirSync(join(out, old))
      writeFileSync(join(out, `${old}.json`), JSON.stringify({ due: true, bytes: statSync(join(out, old)).size }))
      const { exitCode, result } = await due()
      expect(exitCode).toBe(1)
      expect(result.data).toMatchObject({ due: true, removed: [], lost: [], kept: 2 })
      expect(result.diagnostics.map((diagnostic) => diagnostic.message)).toEqual([`Older than 30d, and could not be deleted from ${out}: ${old}.`])
      expect(await rows()).toMatchObject([{ file: old, removed: false }, { verified: true, removed: false }])
    }, 60_000)

    test('a copy that is no longer there stops counting, another is made at once, and people are told', async () => {
      const first = await due()
      expect(first.exitCode).toBe(0)
      // The directory ended with the container that wrote in it.
      const away = `${out}-away`
      renameSync(out, away)
      const second = await due()
      expect(second.exitCode).toBe(1)
      expect(second.result.data).toMatchObject({ due: true, lost: [first.result.data.file], kept: 1 })
      expect(second.result.diagnostics).toMatchObject([{ id: 'FW-BACKUP-002', severity: 'error', message: expect.stringContaining(`A verified copy is no longer in ${out}`) }])
      expect(await sql`select name, pending from fellow_alerts`).toEqual([{ name: 'backup:lost', pending: ['ops@x.test'] }])
      const third = await due()
      expect([third.exitCode, third.result.data.due, third.result.data.lost]).toEqual([0, false, []]) // said once

      // A disk that was not mounted, and is again.
      for (const name of readdirSync(away)) renameSync(join(away, name), join(out, name))
      rmSync(away, { recursive: true })
      expect((await due()).exitCode).toBe(0)
      expect((await rows()).map((row) => row.removed)).toEqual([false, false])

      // One that was changed is not the copy that was verified.
      appendFileSync(join(out, second.result.data.file), 'x')
      const changed = await due()
      expect([changed.exitCode, changed.result.data.due, changed.result.data.lost]).toEqual([1, false, [second.result.data.file]])
    }, 60_000)

    test('a disk that is full, or a directory that cannot be written, is a failure that is recorded', async () => {
      writeFileSync(out, 'a file where the directory should be')
      const { exitCode, result } = await due()
      expect(exitCode).toBe(1)
      expect(result.diagnostics[0]!.message).toContain('The copy could not be kept:')
      expect(await rows()).toMatchObject([{ verified: false, finished: true, error: expect.stringContaining('The copy could not be kept:') }])
    })

    test('an attempt that was stopped leaves nothing behind, and two never run together', async () => {
      mkdirSync(out, { recursive: true })
      const stopped = named(1)
      writeFileSync(join(out, `${stopped}.partial`), 'half')
      writeFileSync(join(out, `${stopped}.json`), JSON.stringify({ due: true, bytes: 4 }))
      await insert(stopped, 1, false)
      // Whole, by its name, and nothing beside it says who made it: it is not for `--due` to delete.
      const unknown = named(2)
      writeFileSync(join(out, unknown), 'dump')
      await insert(unknown, 2, false)
      const lock = new SQL(process.env.DATABASE_URL!, { max: 1 })
      await lock`select pg_advisory_lock(hashtext('fellow_backups'))`
      const second = await due()
      expect([second.exitCode, second.result.data]).toEqual([0, { due: true, running: true }])
      expect(existsSync(join(out, `${stopped}.partial`))).toBe(true)
      await lock.close()
      const { result } = await due()
      expect(readdirSync(out).sort()).toEqual([unknown, result.data.file, `${result.data.file}.json`])
      expect((await rows())[0]).toMatchObject({ file: stopped, finished: true, verified: false, error: 'The process that made it was stopped.' })
    }, 60_000)

    test('what is restored belongs to the application, which goes on reading it', async () => {
      const copy = await due()
      const file = relative(app, join(out, copy.result.data.file))
      await sql`insert into fellow_alerts (name, title, detail, action, pending) values ('after the copy', '', '', '', '{}')`
      expect((await fellow(['restore', file])).result.diagnostics.map((diagnostic) => diagnostic.id)).toEqual(['FW-APPROVAL-001'])
      approveRestore(file, process.env.DATABASE_URL)
      const { exitCode, result } = await fellow(['restore', file])
      expect(result.diagnostics).toEqual([])
      expect(exitCode).toBe(0)
      expect([...(await sql`select name from fellow_alerts`)]).toEqual([])
      expect([...(await sql`select distinct tableowner = current_user as own from pg_tables where schemaname = current_schema()`)]).toEqual([{ own: true }])
      expect([...(await sql`select count(*)::int as unforced from pg_class where relrowsecurity and not relforcerowsecurity and relnamespace = current_schema()::regnamespace`)]).toEqual([{ unforced: 0 }])
    }, 60_000)

    test('a copy that was cut short does not count', async () => {
      // The real pg_dump, and then the end of the file goes away.
      const { exitCode, result } = await due({ PATH: pathWith({ pg_dump: `${Bun.which('pg_dump')} "$@" || exit $?\nfor argument; do [ "$before" = --file ] && truncate -s -200 "$argument"; before=$argument; done\nexit 0` }) })
      expect(exitCode).toBe(1)
      expect(result.diagnostics[0]!.message).toStartWith('pg_restore cannot read the copy: ')
      expect(readdirSync(out)).toEqual([])
    }, 60_000)

    test('a copy of another database does not count', async () => {
      const other = new URL(process.env.FELLOW_BACKUP_DATABASE_URL!)
      other.pathname = '/postgres'
      const { exitCode, result } = await due({ FELLOW_BACKUP_DATABASE_URL: other.href })
      expect(exitCode).toBe(1)
      expect(result.diagnostics[0]!.message).toBe('The copy does not have the record made just before it.')
      expect(readdirSync(out)).toEqual([])
      expect(await rows()).toMatchObject([{ verified: false, finished: true, error: 'The copy does not have the record made just before it.' }])
    }, 60_000)
  })
})
