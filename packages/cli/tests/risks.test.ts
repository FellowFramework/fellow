import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import type { Diagnostic } from '@fellowframework/core'
import { loadProject } from '@fellowframework/core/project'
import { systemCode } from '../src/agent/system'

interface Case {
  /** Body of the handler, which receives `input`. */
  run: string
  imports?: string
  /** A service of its own, in `services/<name>.ts`. */
  service?: string
  method?: 'GET' | 'POST' | 'DELETE'
  access?: string
  atomic?: boolean
}

const NOTE = "import { getNote, listNotes } from '../services/notes'"

/** Mistakes, by the rule that has to say it. */
const WRONG: Record<string, Record<string, Case>> = {
  'FW-SQL-004': {
    'update-all': { method: 'POST', run: 'await sql`update fwrisk_notes set quantity = 0`' },
    'delete-all': { method: 'POST', run: "await sql`-- where nothing says which\n    delete from fwrisk_notes`" },
    'where-in-a-text': { method: 'POST', run: "await sql`update fwrisk_notes set title = 'where am I'`" },
    'where-in-a-subquery': { method: 'POST', run: 'await sql`update fwrisk_notes set quantity = (select count(*) from fwrisk_items i where i.note_id = fwrisk_notes.id)`' },
    'after-a-with': { method: 'POST', run: 'await sql`with kept as (select id from fwrisk_notes where quantity > 1) update fwrisk_notes set quantity = 0`' },
  },
  'FW-SQL-005': {
    glued: { run: "return query(`select id from fwrisk_notes where title = '${input.query.q}'`)" },
    summed: { run: 'const { q } = input.query\n    const text = "select id from fwrisk_notes where title = \'" + q.trim() + "\'"\n    return query(text)' },
    'in-a-service': { imports: "import { search } from '../services/in-a-service'", run: 'return search(input.query.q)', service: "import { query } from '@fellowframework/core'\nexport const search = (term: string) => query(`select id from fwrisk_notes where title like '%${term}%'`)\n" },
    'through-options': {
      imports: "import { search } from '../services/through-options'",
      run: "return search({ term: input.query.q, limit: 5 })",
      service: "import { query } from '@fellowframework/core'\nconst clause = (text: string) => `title = '${text}'`\nexport function search({ term, limit }: { term: string; limit: number }) {\n  return query(`select id from fwrisk_notes where ${clause(term)} limit ${limit}`)\n}\n",
    },
    ordered: { run: 'return query(`select id from fwrisk_notes order by ${input.query.q}`)' },
    'added-later': { run: "let text = 'select id from fwrisk_notes where true'\n    if (input.query.q) text += ` and title = '${input.query.q}'`\n    return query(text)" },
    'list-of-conditions': { run: "const where = ['true']\n    if (input.query.q) where.push(`title = '${input.query.q}'`)\n    return query(`select id from fwrisk_notes where ${where.join(' and ')}`)" },
    'given-later': { run: "let term: string\n    term = input.query.q\n    return query(`select id from fwrisk_notes where title = '${term}'`)" },
    'many-pieces': { run: "const { q } = input.query\n    return query('select id from fwrisk_notes where title = \\'' + q + '\\' and a' + ' and b' + ' and c' + ' and d' + ' and e' + ' and f' + ' and g' + ' and h' + ' and i' + ' and j' + ' and k' + ' and l' + ' and m')" },
    'checked-in-the-other-case': { run: "if (/^\\d+$/.test(input.query.q)) return query(`select id from fwrisk_notes where quantity = ${input.query.q}`)\n    return query(`select id from fwrisk_notes where title like '%${input.query.q}%'`)" },
  },
  'FW-SQL-006': {
    loop: { imports: NOTE, run: 'const found = []\n    for (const { id } of await listNotes()) found.push(await getNote(id))\n    return found' },
    'at-once': { imports: NOTE, run: 'return Promise.all((await listNotes()).map(async ({ id }) => ({ id, note: await getNote(id) })))' },
    'by-name': { imports: NOTE, run: 'return Promise.all((await listNotes()).map((note) => note.id).map(getNote))' },
    counted: { imports: NOTE, run: 'const notes = await listNotes()\n    const found = []\n    for (let i = 0; i < notes.length; i++) found.push(await getNote(notes[i]!.id))\n    return found' },
    emptied: { imports: NOTE, run: 'const notes = await listNotes()\n    const found = []\n    while (notes.length) found.push(await getNote(notes.pop()!.id))\n    return found' },
    'by-key': { imports: NOTE, run: 'const notes = Object.fromEntries((await listNotes()).map((note) => [note.id, note]))\n    const found = []\n    for (const id in notes) found.push(await getNote(id))\n    return found' },
    'a-list-that-grew': { imports: NOTE, run: 'const ids: string[] = []\n    for (const { id } of await listNotes()) ids.push(id)\n    return Promise.all(ids.map((id) => getNote(id)))' },
    'own-query': { imports: NOTE, run: 'const found = []\n    for (const { id } of await listNotes()) found.push(await sql`select title from fwrisk_notes where id = ${id}`)\n    return found' },
    'deep-inside': { imports: "import { details } from '../services/deep-inside'", run: 'return details()', service: "import { transaction } from '@fellowframework/core'\nimport { getNote, listNotes } from './notes'\nexport const details = () => transaction(async () => {\n  const notes = await listNotes()\n  return Promise.all(notes.map((note) => transaction(() => getNote(note.id))))\n})\n" },
  },
  'FW-SQL-007': {
    'in-a-variable': { method: 'POST', imports: NOTE, run: 'const note = await getNote(input.body.id)\n    const left = note.quantity - input.body.quantity\n    if (left < 0) throw new Error()\n    await sql`update fwrisk_notes set quantity = ${left} where id = ${note.id}`' },
    'taken-apart': { method: 'POST', imports: NOTE, run: 'const { quantity } = await getNote(input.body.id)\n    await sql`update fwrisk_notes set quantity = ${quantity - 1} where id = ${input.body.id}`' },
    'as-a-list': { method: 'POST', imports: NOTE, run: "const note = await getNote(input.body.id)\n    await query('update fwrisk_notes set quantity = $1 where id = $2', [note.quantity - 1, note.id])" },
    'saved-by-a-service': { method: 'POST', imports: `${NOTE}\nimport { setQuantity } from '../services/saved-by-a-service'`, run: 'const note = await getNote(input.body.id)\n    await setQuantity(note.id, note.quantity - 1)', service: "import { sql } from '@fellowframework/core'\nexport const setQuantity = (id: string, quantity: number) => sql`update fwrisk_notes set quantity = ${quantity} where id = ${id}`\n" },
    sum: { method: 'POST', imports: NOTE, run: 'const note = await getNote(input.body.id)\n    if (note.quantity < 1) throw new Error()\n    await sql`update fwrisk_notes set quantity = ${note.quantity - 1} where id = ${note.id}`' },
    'second-column': { method: 'POST', imports: NOTE, run: "const note = await getNote(input.body.id)\n    await sql`update fwrisk_notes set title = ${'x'}, quantity = ${Math.max(0, note.quantity + 1)} where id = ${note.id}`" },
  },
  'FW-CODE-007': {
    console: { method: 'POST', run: "console.log('sign-in', input.body.password)" },
    'inside-a-text': { method: 'POST', run: 'const { password: senha } = input.body\n    log.info(`sign-in with ${senha}`)' },
    'under-another-name': { method: 'POST', run: "const accessToken = input.body.password\n    log.warn('sign-in', { data: accessToken })" },
    'whole-object': { method: 'POST', run: "const { password } = input.body\n    console.error(JSON.stringify({ password }))" },
    'whole-body': { method: 'POST', run: 'console.log(input.body)' },
    'whole-body-as-text': { method: 'POST', run: 'log.info(`received ${JSON.stringify(input.body)}`)' },
    'copied-body': { method: 'POST', run: "console.log('received', { ...input.body })" },
    'of-the-environment': { run: "console.log('partner', process.env['FWRISK_TOKEN'])" },
  },
  'FW-CODE-008': {
    address: { method: 'POST', run: 'await fetch(input.body.url)' },
    'address-in-a-service': { method: 'POST', imports: "import { load } from '../services/address-in-a-service'", run: 'await load(input.body.url)', service: 'export async function load(address: string) {\n  const url = new URL(address)\n  return fetch(url)\n}\n' },
    host: { method: 'POST', run: 'await fetch(`https://${input.body.url}/feed`)' },
    'each-of-a-list': { method: 'POST', run: 'for (const url of input.body.urls) await fetch(url)' },
    'each-by-its-name': { method: 'POST', imports: "import { load } from '../services/each-by-its-name'", run: 'await Promise.all(input.body.urls.map(load))', service: 'export async function load(address: string) {\n  return (await fetch(address)).status\n}\n' },
    'glued-host': { method: 'POST', run: "await fetch('https://' + input.body.host + '/feed')" },
    'host-that-goes-on': { method: 'POST', run: 'await fetch(`https://api.example.org${input.body.url}`)' },
    'another-way-to-say-fetch': { method: 'POST', run: 'await globalThis.fetch(new Request(input.body.url))' },
    'over-the-base': { method: 'POST', run: "await fetch(new URL(input.body.url, 'https://api.example.org'))" },
  },
  'FW-ROUTE-015': {
    'delete-with-read': { method: 'DELETE', access: "{ permission: 'fwrisk.note.read' }", run: 'await sql`delete from fwrisk_notes where id = ${input.query.id}`' },
    'text-at-run-time': { method: 'POST', access: "{ permission: 'fwrisk.note.read' }", run: "const table = 'fwrisk_notes'\n    await query(`delete from ${table} where id = $1`, [input.body.id])" },
    'update-after-a-with': { method: 'POST', access: "{ permission: 'fwrisk.note.read' }", run: 'await sql`with one as (select id from fwrisk_notes where id = ${input.body.id}) update fwrisk_notes set quantity = 0 from one where one.id = fwrisk_notes.id`' },
    'write-with-read': { method: 'POST', access: "{ permission: 'fwrisk.note.read' }", run: "await sql`with gone as (delete from fwrisk_notes where id = ${input.body.id} returning id) select id from gone`" },
  },
}

Object.assign(WRONG, {
  'FW-ROUTE-018': {
    'recorded-apart': { method: 'POST', run: "await sql`update fwrisk_notes set quantity = 0 where id = ${input.body.id}`\n    await audit('fwrisk.note.cleared')" },
    'recorded-by-a-service': { method: 'POST', access: "'authenticated'", imports: "import { clear } from '../services/recorded-by-a-service'", run: 'await clear(input.body.id)', service: "import { audit, sql } from '@fellowframework/core'\nexport async function clear(id: string) {\n  await sql`update fwrisk_notes set quantity = 0 where id = ${id}`\n  await audit('fwrisk.note.cleared', { resource: { type: 'note', id } })\n}\n" },
    'recorded-after-its-transaction': { method: 'POST', run: "await transaction(async () => {\n      await sql`update fwrisk_notes set quantity = 0 where id = ${input.body.id}`\n    })\n    await audit('fwrisk.note.cleared')" },
    'recorded-through-a-helper': { method: 'POST', imports: "import { each } from '../services/recorded-through-a-helper'", run: "await sql`update fwrisk_notes set quantity = 0 where id = ${input.body.id}`\n    await each(['a'], async (one) => audit(one))", service: 'export async function each<T>(list: T[], work: (one: T) => Promise<unknown>) {\n  for (const one of list) await work(one)\n}\n' },
    'saved-for-another-tenant': { method: 'POST', atomic: true, run: "await runAsTenant(input.body.id, async () => {\n      await sql`update fwrisk_notes set quantity = 0 where id = ${input.body.id}`\n    })" },
  },
} satisfies Record<string, Record<string, Case>>)

/** What looks like them and is right. */
const RIGHT: Record<string, Case> = {
  'recorded-together': { method: 'POST', atomic: true, run: "await sql`update fwrisk_notes set quantity = 0 where id = ${input.body.id}`\n    await audit('fwrisk.note.cleared')" },
  'recorded-in-its-transaction': { method: 'POST', run: "await transaction(async () => {\n      await sql`update fwrisk_notes set quantity = 0 where id = ${input.body.id}`\n      await audit('fwrisk.note.cleared')\n    })" },
  'recorded-in-the-transaction-of-a-service': { method: 'POST', imports: "import { together } from '../services/recorded-in-the-transaction-of-a-service'", run: "await together(async () => {\n      await sql`update fwrisk_notes set quantity = 0 where id = ${input.body.id}`\n      await audit('fwrisk.note.cleared')\n    })", service: "import { transaction } from '@fellowframework/core'\nexport const together = <T>(work: () => Promise<T>) => transaction(work)\n" },
  // What is started has a transaction of its own, later: it is no part of the change.
  'atomic-that-emits': { method: 'POST', atomic: true, imports: "import { emitEvent } from '@fellowframework/core'\nimport changed from '../events/changed'", run: "await sql`update fwrisk_notes set quantity = 0 where id = ${input.body.id}`\n    await audit('fwrisk.note.cleared')\n    await emitEvent(changed, { id: input.body.id })" },
  'atomic-that-queues': { method: 'POST', atomic: true, imports: "import { dispatch } from '@fellowframework/core'\nimport copy from '../jobs/copy'", run: "await sql`update fwrisk_notes set quantity = 0 where id = ${input.body.id}`\n    await audit('fwrisk.note.cleared')\n    await dispatch(copy, { id: input.body.id })" },
  'queued-work-that-records': { method: 'POST', imports: "import { dispatch } from '@fellowframework/core'\nimport copy from '../jobs/copy'", run: 'await sql`update fwrisk_notes set quantity = 0 where id = ${input.body.id}`\n    await dispatch(copy, { id: input.body.id })' },
  'records-a-failure': { method: 'POST', run: "await sql`update fwrisk_notes set quantity = 0 where id = ${input.body.id}`\n    if (input.body.id === 'x') await audit('fwrisk.note.cleared', { outcome: 'failure' })" },
  'only-named-audit': { method: 'POST', run: "const kept = { audit: input.body.id }\n    await sql`update fwrisk_notes set quantity = 0 where id = ${kept.audit}`" },
  'reads-another-tenant': { method: 'POST', atomic: true, run: "await runAsTenant(input.body.id, async () => {\n      await sql`select id from fwrisk_notes`\n    })\n    await sql`update fwrisk_notes set quantity = 0 where id = ${input.body.id}`\n    await audit('fwrisk.note.cleared')" },
  'records-what-was-read': { method: 'POST', imports: NOTE, run: "await getNote(input.body.id)\n    await audit('fwrisk.note.read')" },
  parameter: { run: "return Promise.all([sql`select id from fwrisk_notes where title = ${input.query.q}`, query('select id from fwrisk_notes where title = $1', [input.query.q])])" },
  'from-a-list': { imports: "import { sorted } from '../services/from-a-list'", run: 'return sorted(input.query.order, input.query.limit)', service: "import { query } from '@fellowframework/core'\nconst BY = { newest: 'created_at desc', oldest: 'created_at' } as const\nexport const sorted = (order: 'newest' | 'oldest', limit: number) => query(`select id from fwrisk_notes order by ${BY[order]} limit ${limit}`)\n" },
  placeholders: { run: "const where = ['true']\n    const values: unknown[] = []\n    if (input.query.q) {\n      values.push(input.query.q)\n      where.push(`title = $${values.length}`)\n    }\n    return query(`select id from fwrisk_notes where ${where.join(' and ')}`, values)" },
  'placeholders-of-a-list': { method: 'POST', run: "const marks = input.body.urls.map((_, i) => `$${i + 1}`).join(', ')\n    return query(`select id from fwrisk_notes where title in (${marks})`, input.body.urls)" },
  'column-of-a-list': { run: "const COLUMNS = ['title', 'created_at']\n    const column = COLUMNS.includes(input.query.q) ? input.query.q : 'created_at'\n    return query(`select id from fwrisk_notes order by ${column}`)" },
  'column-or-an-error': { run: "const { q } = input.query\n    if (!/^[a-z_]+$/.test(q)) throw new Error('fwrisk')\n    return query(`select id from fwrisk_notes order by ${q}`)" },
  'column-that-falls-back': { run: "let { q: column } = input.query\n    if (!['title', 'created_at'].includes(column)) column = 'title'\n    return query(`select id from fwrisk_notes order by ${column}`)" },
  'only-letters': { run: "return query(`select id from fwrisk_notes where title = '${input.query.q.replace(/[^a-z]/g, '')}'`)" },
  recursive: {
    imports: "import { report } from '../services/recursive'",
    run: 'return report(input.query.id)',
    service: `import { query, sql } from '@fellowframework/core'
type Expr = { op: 'and' | 'or' | 'eq' | 'ne' | 'gt' | 'lt' | 'ge' | 'le'; left: Expr; right: Expr } | { op: 'column'; name: 'title' | 'quantity' } | { op: 'value'; position: number }
function toSql(expr: Expr): string {
  switch (expr.op) {
${['and', 'or', 'eq', 'ne', 'gt', 'lt', 'ge', 'le'].map((op) => `    case '${op}':\n      return \`(\${toSql(expr.left)} ${op} \${toSql(expr.right)})\``).join('\n')}
    case 'column':
      return expr.name
    case 'value':
      return \`$\${expr.position}\`
  }
}
export async function report(id: string) {
  const [saved] = await sql<{ filter: Expr }>\`select filter from fwrisk_reports where id = \${id}\`
  return query(\`select id from fwrisk_notes where \${toSql(saved!.filter)}\`)
}
`,
  },
  'an-enum': { run: 'return query(`select id from fwrisk_notes order by created_at ${input.query.direction}`)' },
  'chosen-by-the-code': { imports: "import { column } from '../services/chosen-by-the-code'", run: 'return query(`select id from fwrisk_notes order by ${column(input.query.q)}`)', service: "export function column(asked: string): string {\n  if (asked === 'title') return 'title'\n  return 'created_at'\n}\n" },
  'fixed-list': { run: "const found = []\n    for (const kind of ['a', 'b']) found.push(await sql`select id from fwrisk_notes where title = ${kind}`)\n    return found" },
  'named-list': { imports: "import { kinds } from '../services/named-list'", run: 'return Promise.all(Object.keys(kinds).map((kind) => sql`select id from fwrisk_notes where title = ${kind}`))', service: "export const kinds = { a: 'A', b: 'B' } as const\n" },
  'set-of-kinds': { run: "const kinds = new Set(['a', 'b'])\n    const found = []\n    for (const kind of kinds) found.push(await sql`select id from fwrisk_notes where title = ${kind}`)\n    return found" },
  'options-of-an-enum': { run: "const Kind = z.enum(['a', 'b'])\n    return Promise.all(Kind.options.map((kind) => sql`select id from fwrisk_notes where title = ${kind}`))" },
  'days-of-a-week': { imports: "import { week } from '../services/days-of-a-week'", run: 'return Promise.all(week().map((day) => sql`select id from fwrisk_notes where quantity = ${day}`))', service: 'export const week = () => [0, 1, 2, 3, 4, 5, 6]\n' },
  'some-parts': { run: "const parts = ['a']\n    if (input.query.q) parts.push('b')\n    return Promise.all(parts.map((part) => sql`select id from fwrisk_notes where title = ${part}`))" },
  'in-batches': { method: 'GET', imports: `${NOTE}\nimport { batches } from '../services/in-batches'`, run: 'const ids = (await listNotes()).map((note) => note.id)\n    const found = []\n    for (const batch of batches(ids)) found.push(...(await sql`select title from fwrisk_notes where id = any(${batch}::uuid[])`))\n    for (let i = 0; i < ids.length; i += 500) found.push(...(await sql`select title from fwrisk_notes where id = any(${ids.slice(i, i + 500)}::uuid[])`))\n    return found', service: 'export function batches(ids: string[]): string[][] {\n  const all: string[][] = []\n  for (let i = 0; i < ids.length; i += 500) all.push(ids.slice(i, i + 500))\n  return all\n}\n' },
  'each-tenant': { imports: NOTE, run: "const found = []\n    for (const tenant of await listTenants()) found.push(await runAsTenant(tenant.id, () => listNotes()))\n    return found" },
  'until-found': { imports: NOTE, run: 'for (const { id } of await listNotes()) {\n      const note = await getNote(id)\n      if (note.quantity > 0) return note\n    }\n    return null' },
  'no-query-inside': { imports: NOTE, run: 'return (await listNotes()).map((note) => ({ id: note.id.toUpperCase() }))' },
  'writes-each': { method: 'POST', imports: NOTE, run: 'for (const { id } of await listNotes()) await sql`update fwrisk_notes set quantity = 0 where id = ${id}`' },
  'all-on-purpose': { method: 'POST', run: 'await sql`update fwrisk_notes set quantity = 0 where true`' },
  upsert: { method: 'POST', run: "await sql`insert into fwrisk_notes (tenant_id, title) values (${input.body.id}, 'x') on conflict (id) do update set title = excluded.title`" },
  'sum-in-the-database': { method: 'POST', run: 'await sql`update fwrisk_notes set quantity = quantity - ${1} where id = ${input.body.id} and quantity >= ${1}`' },
  'sum-of-the-request': { method: 'POST', run: 'await sql`update fwrisk_notes set quantity = ${Math.round(input.body.quantity * 100)} where id = ${input.body.id}`' },
  'text-of-the-row': { method: 'POST', imports: NOTE, run: "const note = await getNote(input.body.id)\n    await sql`update fwrisk_notes set title = ${note.title + ' (copy)'} where id = ${note.id}`" },
  locked: { method: 'POST', run: 'const [note] = await sql<{ quantity: number }>`select quantity from fwrisk_notes where id = ${input.body.id} for update`\n    await sql`update fwrisk_notes set quantity = ${note!.quantity - 1} where id = ${input.body.id}`' },
  'locked-by-the-caller': { method: 'POST', imports: "import { take } from '../services/locked-by-the-caller'", run: 'await transaction(async () => {\n      const [note] = await sql<{ id: string; quantity: number }>`select id, quantity from fwrisk_notes where id = ${input.body.id} for update`\n      await take(note!)\n    })', service: "import { sql } from '@fellowframework/core'\nexport const take = (note: { id: string; quantity: number }) => sql`update fwrisk_notes set quantity = ${note.quantity - 1} where id = ${note.id}`\n" },
  compared: { method: 'POST', imports: NOTE, run: 'const note = await getNote(input.body.id)\n    await sql`update fwrisk_notes set quantity = ${note.quantity - 1} where id = ${note.id} and quantity = ${note.quantity}`' },
  'hidden-by-the-logger': { method: 'POST', run: "const { password } = input.body\n    log.info('sign-in', { password, senha: password })" },
  'about-a-secret': { method: 'POST', run: "const hasToken = !!input.body.password\n    const tokens = 12\n    console.log('sign-in', hasToken, tokens, input.body.password.length)" },
  'token-of-a-page': { method: 'POST', run: "const nextPageToken = input.body.url\n    const palabraClave = input.body.host\n    console.log('page', nextPageToken, palabraClave)\n    for (const token of input.body.url.split(' ')) console.log('word', token)" },
  'only-whether-there-is-one': { method: 'POST', run: "const { password } = input.body\n    console.log('sign-in', password ? 'given' : 'missing')\n    log.info('received', { fields: input.body })" },
  'address-in-a-variable': { method: 'POST', run: 'const url = `https://api.example.org/${input.body.url}`\n    await fetch(url)\n    const API = new URL(`v1/${input.body.url}`, process.env.FWRISK_API)\n    API.searchParams.set("q", input.body.url)\n    API.pathname = input.body.url\n    await fetch(API)' },
  'host-it-knows': { method: 'POST', run: "const url = new URL(input.body.url)\n    if (url.host !== 'api.example.org') throw new Error('fwrisk')\n    await fetch(url)" },
  'host-of-a-table': { method: 'POST', run: "const HOSTS: Record<string, string> = { br: 'https://br.example.org', us: 'https://us.example.org' }\n    await fetch(`${HOSTS[input.body.host]}/feed`)" },
  'fixed-host': { method: 'POST', run: 'await fetch(`https://api.example.org/${input.body.url}`)' },
  'configured-host': { method: 'POST', run: 'await fetch(`${process.env.FWRISK_API}/${input.body.url}`)' },
  safe: { method: 'POST', run: 'await safeFetch(input.body.url)' },
  'checks-who': { method: 'DELETE', access: "{ permission: 'fwrisk.note.read' }", imports: "import { remove } from '../services/checks-who'", run: 'await remove(input.query.id)', service: "import { errors, hasPermission, sql, useIdentity } from '@fellowframework/core'\nexport async function remove(id: string) {\n  if (!hasPermission(useIdentity(), 'fwrisk.note.manage')) throw errors.forbidden('fwrisk.note.manage')\n  await sql`delete from fwrisk_notes where id = ${id}`\n}\n" },
  'takes-from-a-queue': { method: 'POST', access: "{ permission: 'fwrisk.note.read' }", run: 'await sql`with one as (select id from fwrisk_notes where quantity > 0 for update skip locked) select id from one`' },
  'search-by-post': { method: 'POST', access: "{ permission: 'fwrisk.note.read' }", imports: NOTE, run: 'await listNotes()' },
}

const route = (name: string, { run, imports = '', method = 'GET', access, atomic }: Case) => `
import { audit, defineRoute, listTenants, log, query, runAsTenant, safeFetch, sql, transaction, z } from '@fellowframework/core'
${imports}
export default defineRoute({
  id: 'fwrisk.${name}', method: '${method}', path: '/api/fwrisk/${name}', summary: 'Fixture', access: ${access ?? "{ permission: 'fwrisk.note.manage' }"}, tenant: 'required', output: z.any(),${atomic ? ' atomic: true,' : ''}
  input: {
    query: z.object({ id: z.uuid().default(''), q: z.string(), order: z.enum(['newest', 'oldest']), direction: z.enum(['asc', 'desc']), limit: z.coerce.number().int() }),${method === 'GET' ? '' : "\n    body: z.object({ id: z.uuid(), url: z.string(), host: z.string(), urls: z.array(z.string()), password: z.string(), quantity: z.number() }),"}
  },
  async handler({ input }) {
    ${run}
  },
})
`

const FILES: Record<string, string> = {
  'package.json': JSON.stringify({ name: 'fwrisk-app', private: true, type: 'module' }),
  'app.ts': "import { defineApp } from '@fellowframework/core'\nexport default defineApp({ atomicAudit: true })\n",
  'tsconfig.json': JSON.stringify({ compilerOptions: { target: 'ESNext', module: 'Preserve', moduleResolution: 'bundler', strict: true, noUncheckedIndexedAccess: true, skipLibCheck: true, noEmit: true, types: ['bun'] }, include: ['modules'] }),
  'modules/fwrisk/module.ts': `import { defineModule } from '@fellowframework/core'
export default defineModule({ id: 'fwrisk', version: '0.1.0', name: 'Risks', description: 'Fixture', fellow: '*', dependencies: {}, events: { publishes: [], consumes: [] }, requires: ['database'], permissions: { 'fwrisk.note.read': 'Read', 'fwrisk.note.manage': 'Manage' } })
`,
  'modules/fwrisk/services/notes.ts': `import { sql } from '@fellowframework/core'
export interface Note { id: string; title: string; quantity: number }
export const listNotes = () => sql<{ id: string }>\`select id from fwrisk_notes\`
export async function getNote(id: string): Promise<Note> {
  const [note] = await sql<Note>\`select id, title, quantity from fwrisk_notes where id = \${id}\`
  return note!
}
`,
}
Object.assign(FILES, {
  'modules/fwrisk/events/changed.ts': "import { defineEvent, z } from '@fellowframework/core'\nexport default defineEvent({ name: 'fwrisk.changed', version: 1, payload: z.object({ id: z.string() }) })\n",
  'modules/fwrisk/listeners/changed.ts': "import { audit, onEvent, sql } from '@fellowframework/core'\nimport changed from '../events/changed'\nonEvent(changed, async ({ id }) => {\n  await sql`update fwrisk_notes set title = 'x' where id = ${id}`\n  await audit('fwrisk.note.indexed')\n})\n",
  'modules/fwrisk/jobs/copy.ts': "import { audit, defineJob, runAsTenant, sql, z } from '@fellowframework/core'\nexport default defineJob({ name: 'fwrisk.copy', payload: z.object({ id: z.string() }), async handler({ id }) {\n  await runAsTenant(id, () => sql`insert into fwrisk_notes (title) values ('x')`)\n  await audit('fwrisk.note.copied')\n} })\n",
})
const all = { ...Object.assign({}, ...Object.values(WRONG)), ...RIGHT } as Record<string, Case>
for (const [name, one] of Object.entries(all)) {
  FILES[`modules/fwrisk/routes/${name}.ts`] = route(name, one)
  if (one.service) FILES[`modules/fwrisk/services/${name}.ts`] = one.service
}

let root: string
afterAll(() => rmSync(root, { recursive: true, force: true }))

describe('risks the code shows', () => {
  let risks: Diagnostic[]
  beforeAll(async () => {
    // Inside the repository, so `@fellowframework/core` and TypeScript are found like in an application.
    root = mkdtempSync(join(import.meta.dir, '.tmp-app-risks-'))
    for (const [file, text] of Object.entries(FILES)) {
      mkdirSync(dirname(join(root, file)), { recursive: true })
      writeFileSync(join(root, file), text)
    }
    const read = await systemCode(await loadProject(root))
    expect(read.reason).toBe('')
    risks = read.risks
  })
  const accused = (id: string) => risks.filter((risk) => risk.id === id).map((risk) => basename(risk.file!, '.ts')).sort()

  for (const [id, cases] of Object.entries(WRONG)) {
    test(`${id} is said of each mistake, and of nothing that only looks like it`, () => {
      expect(accused(id)).toEqual(Object.keys(cases).sort())
    })
  }

  test('each one is a warning, says where it is and what to do', () => {
    expect(risks.every((risk) => risk.severity === 'warning' && !!risk.suggestion)).toBe(true)
    const of = (file: string) => risks.find((risk) => risk.file === `modules/fwrisk/${file}.ts`)!
    expect(of('services/in-a-service')).toMatchObject({ id: 'FW-SQL-005', line: 2 })
    expect(of('routes/loop').message).toBe('`getNote`, which asks the database, runs for each item of `listNotes(…)`: a list of 100 asks 100 times.')
    expect(of('routes/console').message).toStartWith('`password` is written to the log')
    expect(of('routes/sum')).toMatchObject({ id: 'FW-SQL-007', line: 13 })
    expect(of('routes/recorded-apart').message).toStartWith('POST /api/fwrisk/recorded-apart changes data in one transaction and records it in another')
    expect(of('routes/delete-with-read').message).toContain('DELETE /api/fwrisk/delete-with-read changes data, asks for "fwrisk.note.read"')
  })
})
