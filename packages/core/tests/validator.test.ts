import { describe, expect, test } from 'bun:test'
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { isSameMigration, migrationChecksum, statementsChecksum } from '../src/project/sql-analysis'
import { analyzeMigration, buildIntelligence, buildOpenApi, generateClientTypes, loadProject, sortModules, validateProject } from '../src/project'

const root = join(import.meta.dir, 'fixtures/broken')

test('reports every architecture violation of the broken fixture with stable ids and locations', async () => {
  const diagnostics = validateProject(await loadProject(root))
  const found = (id: string, file: string) => diagnostics.find((d) => d.id === id && d.file?.endsWith(file))

  expect(found('FW-LOAD-002', 'billing/routes/broken.ts')).toBeDefined()
  expect(found('FW-MOD-003', 'billing/module.ts')).toBeDefined() // incompatible framework range
  expect(found('FW-MOD-004', 'billing/module.ts')?.message).toContain('ghost')
  expect(found('FW-MOD-005', 'billing/module.ts')?.message).toContain('sales')
  expect(found('FW-MOD-006', 'module.ts')?.message).toContain('→')
  expect(found('FW-MOD-007', 'billing/module.ts')).toBeDefined()
  expect(found('FW-ARCH-001', 'billing/services/report.ts')?.line).toBe(2)
  expect(found('FW-ARCH-003', 'billing/services/report.ts')?.line).toBe(4)
  expect(found('FW-ROUTE-001', 'billing/routes/pay.ts')).toBeDefined()
  expect(found('FW-ROUTE-005', 'billing/routes/pay.ts')).toBeDefined()
  expect(found('FW-ROUTE-006', 'billing/routes/pay.ts')).toBeDefined()
  expect(found('FW-ROUTE-008', 'billing/routes/pay.ts')).toBeDefined()
  expect(found('FW-ROUTE-010', 'billing/routes/open.ts')).toBeDefined()
  expect(found('FW-TEST-001', 'billing/routes/pay.ts')?.severity).toBe('warning')
  expect(found('FW-EVENT-001', 'billing/events/paid.ts')).toBeDefined()
  expect(found('FW-EVENT-002', 'billing/events/paid.ts')).toBeDefined()
  expect(found('FW-MIG-002', '0001_create_invoices.sql')?.message).toContain('"invoices"')
  expect(found('FW-MIG-003', '0001_create_invoices.sql')).toBeDefined()
  expect(found('FW-MIG-004', '0001_create_invoices.sql')?.line).toBe(7)
  expect(found('FW-MIG-005', '0001_create_invoices.sql')?.message).toContain('billing_settings')

  for (const diagnostic of diagnostics) {
    expect(diagnostic.id).toMatch(/^FW-[A-Z]+-\d{3}$/)
    expect(diagnostic.suggestion).toBeString()
  }
  // The well-formed table of the other module raises nothing.
  expect(diagnostics.filter((d) => d.file?.includes('sales/migrations'))).toEqual([])
})

test('names that only the case tells apart, and a migration with only comments, are said', async () => {
  const app = join(import.meta.dir, `.tmp-names-${process.pid}`)
  const write = (file: string, text = 'export {}\n') => {
    mkdirSync(join(app, file, '..'), { recursive: true })
    writeFileSync(join(app, file), text)
  }
  const said = async (...ids: string[]) => validateProject(await loadProject(app)).filter(({ id }) => ids.includes(id)).map(({ id, severity, file, message }) => [id, severity, file, message]).sort()
  try {
    write('package.json', '{ "name": "names", "type": "module" }')
    write('modules/games/module.ts', `export default { id: 'games', version: '0.1.0', name: 'Games', fellow: '*', dependencies: {}, permissions: {} }\n`)
    // An import of a component says its extension, so these two are never taken one for the other.
    write('modules/games/ui/Filters.vue', '<template><p /></template>\n')
    write('modules/games/ui/filters.ts')
    write('modules/games/ui/score.ts', 'export const which = "score.ts"\n')
    write('modules/games/node_modules/other/Score.ts')
    write('modules/games/node_modules/other/score.ts')
    // Bun tells the names of folders apart, and reading a file from disk takes the name that was asked for.
    write('src/forms/date.ts')
    write('src/Forms/date.ts')
    write('src/data/notes.txt', 'a')
    write('src/data/Notes.txt', 'b')
    write('modules/games/migrations/0001_games.sql', '-- Migration: games (games)\n-- fellow:global games_kinds\ncreate table games_kinds (code text primary key);\n')
    write('src/server.ts')
    write('modules/games/services/nitro.config.ts')
    expect(await said('FW-ARCH-005', 'FW-ARCH-006', 'FW-MIG-007')).toEqual([])

    write('modules/games/ui/Score.ts', 'export const which = "Score.ts"\n')
    write('src/lib/Money.tsx')
    write('src/lib/money.ts')
    write('modules/games/migrations/0002_later.sql', '-- Migration: later (games)\n/* nothing; yet */\n')
    expect(await said('FW-ARCH-005', 'FW-MIG-007')).toEqual([
      ['FW-ARCH-005', 'warning', 'modules/games/ui/score.ts', expect.stringContaining('from modules/games/ui/Score.ts: an import of one may load the other')],
      ['FW-ARCH-005', 'warning', 'src/lib/money.ts', expect.stringContaining('from src/lib/Money.tsx')],
      ['FW-MIG-007', 'warning', 'modules/games/migrations/0002_later.sql', 'This migration has only comments: there is nothing to apply.'],
    ])
    // What Nitro would read by itself.
    for (const file of ['nitro.config.ts', '.nitrorc', '.config/nitro.json', 'server.ts']) write(file)
    expect((await said('FW-ARCH-006')).map(([, severity, file]) => [severity, file])).toEqual(['.config/nitro.json', '.nitrorc', 'nitro.config.ts', 'server.ts'].map((file) => ['warning', file]))
  } finally {
    rmSync(app, { recursive: true, force: true })
  }
})

test('detects dependency cycles and still produces an order', async () => {
  const { cycles, ordered } = sortModules((await loadProject(root)).modules)
  expect(cycles).toHaveLength(1)
  expect(ordered.map((module) => module.id).sort()).toEqual(['billing', 'sales'])
})

test('intelligence and OpenAPI are derived from the contracts and are deterministic', async () => {
  const project = await loadProject(root)
  const intel = buildIntelligence(project)
  const billing = intel.modules.find((module) => module.id === 'billing')!
  expect(billing.routes.map((route) => route.id)).toEqual(['billing.open', 'payments.pay'])
  expect(billing.routes[1]!.output).toEqual({ type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'], additionalProperties: false })
  expect(billing.tables).toEqual(['invoices', 'billing_settings'])
  expect(JSON.stringify(buildIntelligence(await loadProject(root)))).toBe(JSON.stringify(intel))

  const openapi = buildOpenApi(project, { title: 'fixture', version: '1.0.0' })
  expect(openapi.openapi).toBe('3.2.1')
  expect(openapi.tags).toEqual(expect.arrayContaining([expect.objectContaining({ name: 'billing', kind: 'nav' })]))
  const operation = openapi.paths['/api/billing/invoices/{id}/pay']!.post as Record<string, unknown>
  expect(operation.operationId).toBe('payments.pay')
  expect(operation['x-fellow-permission']).toBe('billing.invoice.pay')
})

describe('a migration that ran, and what people write around it', () => {
  const sha256 = (text: string) => new Bun.CryptoHasher('sha256').update(text).digest('hex')
  const A = '-- fellow:allow FW-MIG-003 the list has no owner'
  const ran = '-- The countries of the forms.\ncreate table countries (code text primary key);\nupdate countries set code = upper(code);\n'
  const crlf = ran.replaceAll('\n', '\r\n')
  const open = ran.trimEnd()
  const body = "create function say() returns text language plpgsql as $$\nbegin\n  return 'a -- fellow:allow FW-MIG-003 b' || 'x';\nend $$;\n"
  /** What ran, and the file now. */
  const same: [what: string, before: string, now: string][] = [
    ['above', ran, `${A}\n${ran}`],
    ['above, with a longer reason', ran, `${A}\n-- and every tenant reads it\n${ran}`],
    ['above another statement', ran, ran.replace('update', `${A}\n-- and every tenant reads it\nupdate`)],
    ['above, and an empty line', ran, `${A}\n\n${ran}`],
    ['in the comment that was there', ran, ran.replace('create', `${A}\ncreate`)],
    ['at the end of the comment that was there', ran, ran.replace('forms.', 'forms. fellow:allow FW-MIG-003 the list has no owner')],
    ['on the line', ran, ran.replace('upper(code);', `upper(code); ${A}`)],
    ['on the line, going on below', ran, ran.replace('primary key);', `primary key); ${A}\n  -- and every tenant reads it`)],
    ['on a line that ended with a space', ran.replace('key);', 'key); '), ran.replace('key);', `key); ${A}`)],
    ['in a block, above', ran, `/* fellow:allow FW-MIG-003 the list\n   has no owner */\n${ran}`],
    ['in a block, on the line', ran, ran.replace('upper(code);', 'upper(code); /* fellow:allow FW-MIG-003 the list has no owner */')],
    ['at the end of a block that was there', `/* The countries. */\n${ran}`, `/* The countries. fellow:allow FW-MIG-003 the list has no owner */\n${ran}`],
    ['Windows, above', crlf, `${A}\r\n${crlf}`],
    ['Windows, on the line', crlf, crlf.replace('primary key);', `primary key); ${A}`)],
    ['on the last line, without a new line at the end', open, `${open} ${A}`],
    ['below, without a new line at the end', open, `${open}\n${A}`],
    ['below, with a new line that was not there', open, `${open}\n${A}\n`],
    ['two, with reasons of different lengths', ran, `${A}\n-- goes on\n${ran.replace('update', `${A}\nupdate`)}`],
    ['two, one on the line and one above', ran, `${A}\n${ran.replace('upper(code);', `upper(code); ${A}`)}`],
    ['inside a function', body, body.replace('begin\n', `begin\n  ${A}\n`)],
  ]
  test('an answer can be written later, whatever the version that ran it', () => {
    for (const [what, before, now] of same) {
      expect([what, isSameMigration(now, { checksum: sha256(before), statements: null })]).toEqual([what, true])
      expect([what, isSameMigration(now, { checksum: sha256(before), statements: statementsChecksum(before) })]).toEqual([what, true])
      // One that ran with an answer can lose it, once its statements are known.
      expect([what, isSameMigration(before, { checksum: sha256(now), statements: statementsChecksum(now) })]).toEqual([what, true])
    }
    // The digest of the whole file is the one that every version wrote.
    expect(migrationChecksum(ran)).toBe(sha256(ran))
  })

  test('a change in what it does is seen, with an answer beside it or not', () => {
    const values = "insert into countries values ('-- fellow:allow FW-MIG-003 x'), ('one');\n"
    const lines = "insert into countries values ('\n-- fellow:allow FW-MIG-003 x\n-- line one\n-- line two\n');\n"
    const changed: [what: string, before: string, now: string][] = [
      ['another function', ran, ran.replace('upper', 'lower')],
      ['one more statement', ran, `${ran}drop table countries;\n`],
      ['with an answer', ran, `${A}\n${ran.replace('upper', 'lower')}`],
      ['on the line of the answer', ran, ran.replace('upper(code);', `lower(code); ${A}`)],
      ['commented out', ran, ran.replace('update', `${A}\n-- update`)],
      ['a value after a text that looks like an answer', values, values.replace("'one'", "'two'")],
      ['lines of a text', lines, lines.replace('line two', 'line three')],
      ['spaces inside a text', values, values.replace("'one'", "'one '")],
      ['the body of a function', body, body.replace("'x'", "'y'")],
      ['the body of a function, with an answer', body, body.replace("'x'", "'y'").replace('begin\n', `begin\n  ${A}\n`)],
    ]
    for (const [what, before, now] of changed) for (const statements of [null, statementsChecksum(before)]) expect([what, isSameMigration(now, { checksum: sha256(before), statements })]).toEqual([what, false])
  })

  test('any other comment can change once the statements are known, and not before', () => {
    for (const now of [ran.replace('The countries', 'Some countries'), `-- fellow:global countries\n${ran}`, ran.replace('create', '\n\n  create'), crlf]) {
      expect(isSameMigration(now, { checksum: sha256(ran), statements: null })).toBe(false)
      expect(isSameMigration(now, { checksum: sha256(ran), statements: statementsChecksum(ran) })).toBe(true)
    }
  })
})

test('migration analysis ignores comments and finds destructive statements', () => {
  const analysis = analyzeMigration(`
    /* drop table a; */
    create table if not exists "m_items" (id uuid, tenant_id uuid not null, at timestamptz default now());
    alter table m_items enable row level security;
    alter table m_items force row level security;
    alter table m_items drop column at;
    delete from m_items;
  `)
  expect(analysis.creates).toEqual(['m_items'])
  expect(analysis.tenantTables).toEqual(['m_items'])
  expect(analysis.rlsTables).toEqual(['m_items'])
  expect(analysis.destructive.map((entry) => entry.line)).toEqual([6, 7])
})

test('a migration that takes isolation off waits for a person, and one that puts it back does not', () => {
  const opens = (sql: string) => analyzeMigration(sql).destructive.map((entry) => [entry.line, entry.isolation ?? false])
  expect(opens('alter table m_items disable row level security;')).toEqual([[1, true]])
  expect(opens('alter table only public."m_items" no force row level security;')).toEqual([[1, true]])
  expect(opens('drop policy tenant_isolation on m_items;')).toEqual([[1, true]])
  expect(opens('alter role reports with bypassrls;')).toEqual([[1, true]])
  expect(opens('merge into m_items i using m_old o on i.id = o.id when matched then delete;')).toEqual([[1, false]])

  expect(opens('alter table m_items no force row level security;\nupdate m_items set n = 1;\nalter table m_items force row level security;')).toEqual([])
  expect(opens('drop policy if exists "tenant_isolation" on m_items;\ncreate policy tenant_isolation on m_items using (tenant_id = nullif(current_setting(\'app.tenant_id\', true), \'\')::uuid);')).toEqual([])
  // The policies of a table are added up: one for everybody is enough.
  expect(opens('create policy support on m_items for select using (true);')).toEqual([[1, true]])
  expect(opens('create policy support on m_items;')).toEqual([[1, true]])
  expect(opens('alter policy tenant_isolation on m_items using (tenant_id is not null);')).toEqual([[1, true]])
  expect(opens("create policy a on m_items using (tenant_id = current_setting('app.tenant_id')::uuid) with check (true);")).toEqual([[1, true]])
  expect(opens('create policy office on m_items as restrictive using (office = 1);\nalter policy office on m_items using (office = 2);\nalter policy tenant_isolation on m_items rename to b;')).toEqual([])
  expect(opens('-- fellow:global m_items\ncreate policy readers on m_items using (published);')).toEqual([])
  expect(opens('alter table m_items no force row level security;\nalter table m_items no  force row level security;').length).toBe(2)
  // Of another table, before it, or of the other kind: it stays off.
  expect(opens('alter table m_items no force row level security;\nalter table m_other force row level security;')).toEqual([[1, true]])
  expect(opens('alter table m_items force row level security;\nalter table m_items no force row level security;')).toEqual([[2, true]])
  expect(opens('alter table m_items disable row level security;\nalter table m_items force row level security;')).toEqual([[1, true]])
  expect(opens('alter role reports with nobypassrls;\nmerge into m_items i using m_old o on i.id = o.id when matched then update set n = 1;')).toEqual([])
})

test('agent-first code shape rules keep behaviour local and explicit', async () => {
  const diagnostics = validateProject(await loadProject(join(import.meta.dir, 'fixtures/shape'))).filter((d) => d.id.startsWith('FW-CODE-'))
  const at = (id: string) => diagnostics.filter((d) => d.id === id).map((d) => `${d.file!.replace('modules/shop/', '')}:${d.line}`)

  expect(at('FW-CODE-001')).toEqual(['services/large.ts:1'])
  expect(at('FW-CODE-002')).toEqual(['services/orders.ts:4'])
  expect(at('FW-CODE-003')).toEqual(['services/orders.ts:1'])
  expect(at('FW-CODE-004')).toEqual(['index.ts:1']) // public.ts is the boundary and may re-export
  expect(at('FW-CODE-005')).toEqual(['services/orders.ts:11']) // cheapest() adds behaviour, listOrders() only forwards
  // pricing.ts is tested directly; orders.ts and large.ts are reached by nothing.
  expect(at('FW-CODE-006').sort()).toEqual(['services/large.ts:1', 'services/orders.ts:1'])
  expect(diagnostics.find((d) => d.id === 'FW-CODE-002')!.severity).toBe('error')
})

test('discovers .tsx React Inertia pages, generates @fellowframework/react client types and enforces FW-ARCH-004', async () => {
  const dir = join(import.meta.dir, `.tmp-react-val-${process.pid}`)
  try {
    mkdirSync(join(dir, 'modules/home/routes'), { recursive: true })
    mkdirSync(join(dir, 'modules/home/pages'), { recursive: true })
    mkdirSync(join(dir, 'modules/home/tests'), { recursive: true })
    symlinkSync(join(import.meta.dir, '../../../examples/records/node_modules'), join(dir, 'node_modules'), 'dir')
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'react-val', dependencies: { '@fellowframework/core': 'workspace:*', '@fellowframework/react': 'workspace:*' } }))
    writeFileSync(
      join(dir, 'modules/home/module.ts'),
      `import { defineModule } from '@fellowframework/core'\nexport default defineModule({ id: 'home', version: '0.1.0', name: 'Home', description: 'Home module', fellow: '>=1.0.0-alpha.0', dependencies: {}, permissions: {} })\n`,
    )
    writeFileSync(
      join(dir, 'modules/home/routes/welcome.page.ts'),
      `import { definePage, z } from '@fellowframework/core'\nexport default definePage({ id: 'home.welcome.show', path: '/', component: 'home/Welcome', props: z.object({ title: z.string() }), access: 'public', tenant: 'none', handler: () => ({ title: 'Hi' }) })\n`,
    )
    writeFileSync(
      join(dir, 'modules/home/pages/Welcome.tsx'),
      `import { Head } from '@fellowframework/react'\nexport default function Welcome({ title }: { title: string }) { return <><Head title={title} /><h1>{title}</h1></> }\n`,
    )
    writeFileSync(join(dir, 'modules/home/tests/welcome.test.ts'), `// covers home.welcome.show\n`)

    const project = await loadProject(dir)
    expect(project.modules[0]!.components).toEqual(['home/Welcome'])
    expect(project.modules[0]!.componentFiles).toEqual({ 'home/Welcome': 'modules/home/pages/Welcome.tsx' })
    expect(validateProject(project)).toEqual([])
    const gen = generateClientTypes(project)
    expect(gen).toContain("import { createClient } from '@fellowframework/react'")
    expect(gen).toContain("'home/Welcome': () => import('../modules/home/pages/Welcome.tsx')")

    // Importing server-only @fellowframework/core inside a .tsx page triggers FW-ARCH-004.
    writeFileSync(
      join(dir, 'modules/home/pages/Welcome.tsx'),
      `import { getPool } from '@fellowframework/core'\nexport default function Welcome() { return <div>{String(!!getPool)}</div> }\n`,
    )
    const broken = validateProject(await loadProject(dir))
    const arch4 = broken.find((d) => d.id === 'FW-ARCH-004')
    expect(arch4).toBeDefined()
    expect(arch4?.file).toBe('modules/home/pages/Welcome.tsx')
    expect(arch4?.suggestion).toContain('@fellowframework/react')

    // One page with ssr: true and no `ssr` in app.ts renders every page on the server: check says so.
    const pageFile = join(dir, 'modules/home/routes/about.page.ts')
    writeFileSync(join(dir, 'app.ts'), `import { defineApp } from '@fellowframework/core'\nexport default defineApp({})\n`)
    writeFileSync(pageFile, `import { definePage, z } from '@fellowframework/core'\nexport default definePage({ id: 'home.about.show', path: '/about', component: 'home/Welcome', ssr: true, props: z.object({}), access: 'public', tenant: 'none', handler: () => ({}) })\n`)
    writeFileSync(join(dir, 'modules/home/pages/Welcome.tsx'), `export default function Welcome() { return <h1>x</h1> }\n`)
    const ssrWarnings = async () => validateProject(await loadProject(dir)).filter((d) => d.id === 'FW-PAGE-003').map((d) => [d.severity, d.file])
    expect(await ssrWarnings()).toEqual([['warning', 'modules/home/routes/about.page.ts']])
    writeFileSync(join(dir, 'app.ts'), `import { defineApp } from '@fellowframework/core'\nexport default defineApp({ ssr: false })\n`)
    expect(await ssrWarnings()).toEqual([])
    rmSync(pageFile)
    rmSync(join(dir, 'app.ts'))

    // The same through a file of the application: a value import is refused, a type import is not.
    mkdirSync(join(dir, 'modules/home/services'), { recursive: true })
    writeFileSync(join(dir, 'modules/home/schemas.ts'), `import { z } from '@fellowframework/core'\nexport const LIMIT = 10\nexport const input = z.object({ n: z.number() })\nexport type Input = { n: number }\n`)
    writeFileSync(join(dir, 'modules/home/limits.ts'), `export { LIMIT } from './schemas'\n`)
    const page = (imports: string) => writeFileSync(join(dir, 'modules/home/pages/Welcome.tsx'), `import { Head } from '@fellowframework/react'\n${imports}\nexport default function Welcome() { return <Head title="x" /> }\n`)
    const found = async () => validateProject(await loadProject(dir)).filter((d) => d.id === 'FW-ARCH-004')
    page(`import type { Input } from '../schemas'\nimport { type Input as Other } from '../schemas'\nexport type Props = Input | Other`)
    expect(await found()).toEqual([])
    page(`import { LIMIT } from '../limits'\nexport const limit = LIMIT`)
    const indirect = await found()
    expect(indirect.map((d) => [d.file, d.line])).toEqual([['modules/home/pages/Welcome.tsx', 2]])
    expect(indirect[0]!.message).toContain('"../limits", which reaches the server-only "@fellowframework/core" through modules/home/schemas.ts')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('external signed webhook routes omit input.body cleanly and enforce FW-ROUTE-012 when non-public', async () => {
  const dir = join(import.meta.dir, `.tmp-webhook-val-${process.pid}`)
  try {
    mkdirSync(join(dir, 'modules/hooks/routes'), { recursive: true })
    mkdirSync(join(dir, 'modules/hooks/tests'), { recursive: true })
    symlinkSync(join(import.meta.dir, '../../../examples/records/node_modules'), join(dir, 'node_modules'), 'dir')
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'webhook-val', dependencies: { '@fellowframework/core': 'workspace:*' } }))
    writeFileSync(
      join(dir, 'modules/hooks/module.ts'),
      `import { defineModule } from '@fellowframework/core'\nexport default defineModule({ id: 'hooks', version: '0.1.0', name: 'Hooks', description: 'Webhooks', fellow: '>=1.0.0-alpha.0', dependencies: {}, permissions: {} })\n`,
    )
    writeFileSync(
      join(dir, 'modules/hooks/routes/receive.post.ts'),
      `import { defineRoute, z } from '@fellowframework/core'\nexport default defineRoute({ id: 'hooks.receive', method: 'POST', path: '/api/hooks', access: 'public', tenant: 'none', signature: 'external', output: z.object({ ok: z.boolean() }), handler: () => ({ ok: true }) })\n`,
    )
    writeFileSync(join(dir, 'modules/hooks/tests/receive.test.ts'), `// covers hooks.receive\n`)

    expect(validateProject(await loadProject(dir))).toEqual([])

    // External signature on an authenticated or tenant-required route triggers FW-ROUTE-012.
    writeFileSync(
      join(dir, 'modules/hooks/routes/bad.post.ts'),
      `import { defineRoute, z } from '@fellowframework/core'\nexport default defineRoute({ id: 'hooks.bad', method: 'POST', path: '/api/hooks/bad', access: 'authenticated', tenant: 'required', signature: 'external', output: z.object({ ok: z.boolean() }), handler: () => ({ ok: true }) })\n`,
    )
    expect(validateProject(await loadProject(dir)).map((d) => d.id)).toContain('FW-ROUTE-012')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('migration analysis skips function bodies, keeps do blocks, and reads truncate as a statement only', () => {
  const analysis = analyzeMigration(`
create table plenario_itens (id uuid primary key, tenant_id uuid not null);
alter table plenario_itens enable row level security;
alter table plenario_itens force row level security;
create trigger plenario_sem_truncate before truncate on plenario_itens execute function plenario_recusar();
grant select, truncate on plenario_itens to someone;
create or replace function plenario_fechar(p_id uuid) returns void language plpgsql as $fn$
begin
  update plenario_itens set situacao = 'fechada' where id = p_id;
  delete from plenario_itens where id = p_id;
  truncate plenario_itens;
end $fn$;
create function plenario_limpar() returns void language sql begin atomic
  delete from plenario_itens;
end;
do $$
begin
  if true then
    truncate plenario_itens;
  end if;
  update plenario_itens set situacao = 'x';
end $$;
`)
  // The tenant check skips function bodies: only the update of the do block counts.
  // Destructive statements are read everywhere, since a migration can call the function it creates; the trigger and
  // the grant that only name `truncate` are not among them.
  expect(analysis.destructive.map((item) => item.statement.slice(0, 28))).toEqual(['delete from plenario_itens w', 'truncate plenario_itens', 'create function plenario_lim', 'do $$ begin if true then tru'])
  expect(analysis.dmlTargets.map((item) => [item.action, item.table, item.line])).toEqual([['update', 'plenario_itens', 21]])
  expect(analysis.rlsTables).toEqual(['plenario_itens'])
})

test('row-level security is read in one statement, and in a loop over names that the migration writes', () => {
  const isolated = (sql: string) => analyzeMigration(sql).rlsTables
  const loop = (over: string, body = "execute format('alter table %I enable row level security', t);\n    execute format('alter table %I force row level security', t);", variable = '') =>
    `do $$\ndeclare t text;${variable}\nbegin\n  ${over} loop\n    ${body}\n  end loop;\nend $$;`
  expect(isolated('alter table notes_notes enable row level security, force row level security;')).toEqual(['notes_notes'])
  expect(isolated(loop("foreach t in array array['notes_notes', 'public.notes_tags']"))).toEqual(['notes_notes', 'notes_tags'])
  expect(isolated(loop("foreach t in array '{notes_notes, notes_tags}'::text[]"))).toEqual(['notes_notes', 'notes_tags'])
  expect(isolated(loop("for t in select unnest(array['notes_notes'])", "execute 'alter table ' || quote_ident(t) || ' enable row level security, force row level security';"))).toEqual(['notes_notes'])
  expect(isolated(loop('foreach t in array names', undefined, "\n  names constant text[] := array['notes_notes'];"))).toEqual(['notes_notes'])
  // Not forced, another loop, and names that only a query knows.
  expect(isolated(loop("foreach t in array array['notes_notes']", "execute format('alter table %I enable row level security', t);"))).toEqual([])
  expect(isolated(`${loop("foreach t in array array['notes_notes']", "execute format('grant select on %I to reader', t);")}\n${loop("foreach t in array array['notes_tags']")}`)).toEqual(['notes_tags'])
  expect(isolated(loop("for t in select tablename from pg_tables where tablename like 'notes_%'"))).toEqual([])
  // A query says which tables it takes in a list, and names also the ones it leaves out.
  expect(isolated(loop("for t in select relname from pg_class where relname in ('notes_notes', 'notes_tags') and relkind = 'r'"))).toEqual(['notes_notes', 'notes_tags'])
  expect(isolated(loop("for t in select tablename from pg_tables where schemaname = 'public' and tablename = any('{notes_notes}')"))).toEqual(['notes_notes'])
  for (const without of ["tablename <> 'notes_plans'", "tablename not in ('notes_plans')", "tablename <> all(array['notes_plans'])", "tablename != all ('{notes_plans}')"]) {
    expect([without, isolated(loop(`for t in select tablename from pg_tables where schemaname = 'public' and ${without}`))]).toEqual([without, []])
  }
})

test('the OpenAPI document says what enters and which routes refuse who asks too much', async () => {
  const dir = join(import.meta.dir, `.tmp-openapi-${process.pid}`)
  const app = (options: string) => `import { apiKeyBearer, defineApp, rateLimit } from '@fellowframework/core'\n\n// Not here: apiKeyBearer() and rateLimit().\nexport default defineApp({ ${options} })\n`
  const route = (name: string, more = '') => `import { defineRoute, rateLimit, z } from '@fellowframework/core'\nexport default defineRoute({ id: 'notes.${name}', method: 'GET', path: '/api/notes/${name}', access: 'authenticated', tenant: 'required', ${more}output: z.object({}), handler: () => ({}) })\n`
  const document = async () => {
    const { paths, components } = buildOpenApi(await loadProject(dir), { title: 'notes', version: '1.0.0' })
    const limited = Object.values(paths).flatMap(({ get }) => {
      const { operationId, responses } = get as { operationId: string; responses: Record<string, { headers?: object }> }
      return responses['429'] ? [[operationId, Object.keys(responses['429'].headers ?? {})]] : []
    })
    return { limited, bearer: components.securitySchemes.bearer as object }
  }
  try {
    mkdirSync(join(dir, 'modules/notes/routes'), { recursive: true })
    mkdirSync(join(dir, 'node_modules/@fellowframework'), { recursive: true })
    symlinkSync(join(import.meta.dir, '..'), join(dir, 'node_modules/@fellowframework/core'))
    writeFileSync(join(dir, 'package.json'), '{ "name": "notes-app", "private": true, "type": "module" }')
    writeFileSync(join(dir, 'modules/notes/module.ts'), "import { defineModule } from '@fellowframework/core'\nexport default defineModule({ id: 'notes', version: '0.1.0', name: 'Notes', fellow: '*' })\n")
    writeFileSync(join(dir, 'modules/notes/routes/list.ts'), route('list'))
    writeFileSync(join(dir, 'modules/notes/routes/search.ts'), route('search', 'middleware: [rateLimit({ limit: 10, window: 60 })], '))
    writeFileSync(join(dir, 'app.ts'), app(''))
    expect(await document()).toEqual({ limited: [['notes.search', ['Retry-After']]], bearer: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } })
    writeFileSync(join(dir, 'app.ts'), app('bearer: [apiKeyBearer({ permissionsOnly: true })], middleware: [rateLimit({ limit: 120, window: 60 })]'))
    expect(await document()).toEqual({
      limited: [['notes.list', ['Retry-After']], ['notes.search', ['Retry-After']]],
      bearer: { type: 'http', scheme: 'bearer', description: 'An API key (`flw_…`) or a signed access token.' },
    })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('an API key that enters the routes that ask only for a login is said, where it is put together', async () => {
  const dir = join(import.meta.dir, `.tmp-keys-${process.pid}`)
  const route = (name: string, access: string) => `import { defineRoute, z } from '@fellowframework/core'\nexport default defineRoute({ id: 'keys.${name}', method: 'GET', path: '/api/keys/${name}', access: ${access}, tenant: 'required', output: z.object({}), handler: () => ({}) })\n`
  const app = (options: string) => `import { apiKeyBearer, defineApp } from '@fellowframework/core'\n\n// A key enters with apiKeyBearer().\nexport default defineApp({ bearer: [apiKeyBearer(${options})] })\n`
  const said = async () => validateProject(await loadProject(dir)).filter(({ id }) => id === 'FW-ROUTE-017')
  try {
    mkdirSync(join(dir, 'modules/keys/routes'), { recursive: true })
    mkdirSync(join(dir, 'node_modules/@fellowframework'), { recursive: true })
    symlinkSync(join(import.meta.dir, '..'), join(dir, 'node_modules/@fellowframework/core'))
    writeFileSync(join(dir, 'package.json'), '{ "name": "keys-app", "private": true, "type": "module" }')
    writeFileSync(join(dir, 'modules/keys/module.ts'), "import { defineModule } from '@fellowframework/core'\nexport default defineModule({ id: 'keys', version: '0.1.0', name: 'Keys', fellow: '*', permissions: { 'keys.note.read': 'Read' } })\n")
    writeFileSync(join(dir, 'modules/keys/routes/list.ts'), route('list', "{ permission: 'keys.note.read' }"))
    writeFileSync(join(dir, 'app.ts'), app(''))
    // Every route asks for a permission: a key has nothing more than its own.
    expect(await said()).toEqual([])
    writeFileSync(join(dir, 'modules/keys/routes/create.ts'), route('create', "'authenticated'"))
    for (const options of ['', '{}', "{ prefix: 'acme_', cacheTtlSeconds: 5 }"]) {
      writeFileSync(join(dir, 'app.ts'), app(options))
      expect(await said()).toMatchObject([{ severity: 'warning', file: 'app.ts', line: 4, message: expect.stringContaining('the 1 route(s) and channel(s) that ask only for a login, whatever permissions it was made with: keys.create') }])
    }
    for (const options of ['{ permissionsOnly: true }', "{ prefix: 'acme_', permissionsOnly: false }", '{ ...options }', 'options', 'asked']) {
      writeFileSync(join(dir, 'app.ts'), app(options).replace('// A key', 'const asked = { permissionsOnly: true }\n// A key'))
      expect(await said()).toEqual([])
    }
    writeFileSync(join(dir, 'app.ts'), app('options').replace('// A key', "const options = {\n  prefix: 'acme_',\n}\nconst help = 'enters with apiKeyBearer()'\n// A key"))
    expect(await said()).toMatchObject([{ file: 'app.ts', line: 8 }])
    // Put together in a module, as an application with many of them does.
    writeFileSync(join(dir, 'app.ts'), "import { defineApp } from '@fellowframework/core'\nimport { bearer } from './modules/keys/services/bearer'\nexport default defineApp({ bearer })\n")
    mkdirSync(join(dir, 'modules/keys/services'))
    writeFileSync(join(dir, 'modules/keys/services/bearer.ts'), "import { apiKeyBearer } from '@fellowframework/core'\nexport const bearer = [apiKeyBearer()]\n")
    expect(await said()).toMatchObject([{ module: 'keys', file: 'modules/keys/services/bearer.ts', line: 2 }])
    // Or in a folder of its own. A channel without a permission asks only for a login, too.
    rmSync(join(dir, 'modules/keys/services'), { recursive: true })
    rmSync(join(dir, 'modules/keys/routes/create.ts'))
    mkdirSync(join(dir, 'modules/keys/channels'))
    mkdirSync(join(dir, 'lib'))
    writeFileSync(join(dir, 'app.ts'), "import { defineApp } from '@fellowframework/core'\nimport { bearer } from './lib/bearer'\nexport default defineApp({ bearer })\n")
    writeFileSync(join(dir, 'lib/bearer.ts'), "import { apiKeyBearer } from '@fellowframework/core'\nexport const bearer = [apiKeyBearer()]\n")
    expect(await said()).toEqual([])
    writeFileSync(join(dir, 'modules/keys/channels/board.ts'), "import { defineChannel } from '@fellowframework/core'\nexport default defineChannel({ name: 'keys.board' })\n")
    expect(await said()).toMatchObject([{ file: 'lib/bearer.ts', line: 2, message: expect.stringContaining('channel keys.board') }])
    // A public one asks for nothing.
    rmSync(join(dir, 'modules/keys/channels/board.ts'))
    writeFileSync(join(dir, 'modules/keys/channels/open.ts'), "import { defineChannel } from '@fellowframework/core'\nexport default defineChannel({ name: 'keys.open', access: 'public', authorize: () => true })\n")
    expect(await said()).toEqual([])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a role of any module may open the operations dashboard, and give nothing else that nobody declares', async () => {
  const dir = join(import.meta.dir, `.tmp-roles-val-${process.pid}`)
  try {
    mkdirSync(join(dir, 'node_modules/@fellowframework'), { recursive: true })
    symlinkSync(join(import.meta.dir, '..'), join(dir, 'node_modules/@fellowframework/core'))
    writeFileSync(join(dir, 'package.json'), '{ "name": "roles-app", "private": true, "type": "module" }')
    for (const [id, permissions] of [['people', ['fellow.ops.view']], ['places', ['fellow.ops.view', 'fellow.ops.run', 'fellow.*', 'people.note.read']]] as const) {
      mkdirSync(join(dir, 'modules', id), { recursive: true })
      writeFileSync(
        join(dir, 'modules', id, 'module.ts'),
        `import { defineModule } from '@fellowframework/core'\nexport default defineModule({ id: '${id}', version: '0.1.0', name: '${id}', fellow: '*', permissions: {}, roles: { '${id}.operator': { description: 'Runs the installation.', permissions: ${JSON.stringify(permissions)} } } })\n`,
      )
    }
    const refused = validateProject(await loadProject(dir)).filter(({ id }) => id.startsWith('FW-ROLE'))
    expect(refused.map(({ id, module, message }) => `${id} ${module} ${/grants "([^"]+)"/.exec(message)?.[1]}`)).toEqual(['FW-ROLE-002 places fellow.ops.run', 'FW-ROLE-002 places fellow.*', 'FW-ROLE-002 places people.note.read'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('warns when a tenant route takes tenant_id in the body (FW-ROUTE-020) or an output exposes credentials (FW-ROUTE-021)', async () => {
  const dir = join(import.meta.dir, `.tmp-route-sec-${process.pid}`)
  try {
    mkdirSync(join(dir, 'node_modules/@fellowframework'), { recursive: true })
    symlinkSync(join(import.meta.dir, '..'), join(dir, 'node_modules/@fellowframework/core'))
    writeFileSync(join(dir, 'package.json'), '{ "name": "sec-app", "private": true, "type": "module" }')
    mkdirSync(join(dir, 'modules/docs/routes'), { recursive: true })
    writeFileSync(join(dir, 'modules/docs/module.ts'), "import { defineModule } from '@fellowframework/core'\nexport default defineModule({ id: 'docs', version: '0.1.0', name: 'Docs', fellow: '*', permissions: { 'docs.write': 'Write', 'docs.read': 'Read' } })\n")
    // Bad: tenant_id in body on a tenant-required route.
    writeFileSync(
      join(dir, 'modules/docs/routes/create.ts'),
      "import { defineRoute, z } from '@fellowframework/core'\nexport default defineRoute({ id: 'docs.create', method: 'POST', path: '/api/docs', access: { permission: 'docs.write' }, tenant: 'required', input: { body: z.object({ title: z.string(), tenant_id: z.uuid().optional() }) }, output: z.object({ id: z.string() }), handler: async () => ({ id: '1' }) })\n",
    )
    // Bad: nested password_hash in output.
    writeFileSync(
      join(dir, 'modules/docs/routes/list.ts'),
      "import { defineRoute, z } from '@fellowframework/core'\nexport default defineRoute({ id: 'docs.list', method: 'GET', path: '/api/docs', access: { permission: 'docs.read' }, tenant: 'required', output: z.object({ items: z.array(z.object({ id: z.string(), password_hash: z.string().optional() })) }), handler: async () => ({ items: [] }) })\n",
    )
    // OK: login-style route with tenant: 'none' and csrf_token/access_token in output.
    writeFileSync(
      join(dir, 'modules/docs/routes/login.ts'),
      "import { defineRoute, z } from '@fellowframework/core'\nexport default defineRoute({ id: 'docs.login', method: 'POST', path: '/api/login', access: 'public', tenant: 'none', input: { body: z.object({ email: z.string(), tenant_id: z.uuid().optional() }) }, output: z.object({ csrf_token: z.string(), access_token: z.string() }), handler: async () => ({ csrf_token: 'c', access_token: 'a' }) })\n",
    )
    const found = validateProject(await loadProject(dir)).filter(({ id }) => id === 'FW-ROUTE-020' || id === 'FW-ROUTE-021')
    expect(found.map(({ id, file, severity }) => ({ id, file, severity })).sort((a, b) => a.id.localeCompare(b.id))).toEqual([
      { id: 'FW-ROUTE-020', file: 'modules/docs/routes/create.ts', severity: 'warning' },
      { id: 'FW-ROUTE-021', file: 'modules/docs/routes/list.ts', severity: 'warning' },
    ])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
