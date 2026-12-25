import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { Diagnostic, EntityDefinition } from '@fellowframework/core'
import { analyzeMigration } from '@fellowframework/core/project'
import { factoryFile, inferFieldsFromEntity } from './generators-app'
import { GENERATOR_OPTIONS, addPermissions, needsModuleActivationInTest, requireDeclaredPermission, requireModule } from './generators'
import { camel, pascal, resourceNames, words, type ResourceNames } from './names'
import { executePlan, type PlannedFile } from './plan'
import { UsageError, requireArg, type Command } from './runtime'

interface Migrations {
  dir: string
  files: { name: string; sql: string }[]
}

async function loadEntity(root: string, file: string, reference: string): Promise<EntityDefinition> {
  const absolute = join(root, file)
  if (!existsSync(absolute)) throw new UsageError(`Entity ${reference} does not exist. Run \`fellow make:entity ${reference} --fields ...\` first.`)
  let definition: Partial<EntityDefinition> | undefined
  try {
    definition = (await import(pathToFileURL(absolute).href)).default as Partial<EntityDefinition> | undefined
  } catch (cause) {
    throw new UsageError(`Could not load ${file}: ${(cause as Error).message}. Fix it (fellow check) and run the command again.`)
  }
  if (!definition?.table || !definition.schema) throw new UsageError(`${file} must default-export defineEntity({...}).`)
  return definition as EntityDefinition
}

/** Text on the wire that PostgreSQL usually keeps in a type of its own. */
const NOT_TEXT = new Set(['uuid', 'guid', 'date', 'datetime', 'time', 'duration'])

/** The fields of an entity, and the ones that are text. Null when the schema is not an object. */
function fieldsOf(schema: EntityDefinition['schema']): { all: string[]; text: string[] } | null {
  interface Kind {
    type?: string
    format?: string
    innerType?: { def: Kind }
  }
  const { shape } = schema as { shape?: Record<string, { def: Kind }> }
  if (!shape) return null
  const isText = (def: Kind): boolean => (def.innerType ? isText(def.innerType.def) : def.type === 'enum' || (def.type === 'string' && !NOT_TEXT.has(def.format ?? '')))
  return { all: Object.keys(shape), text: Object.keys(shape).filter((name) => isText(shape[name]!.def)) }
}

function migrationsOf(root: string, module: string): Migrations {
  const dir = `modules/${module}/migrations`
  const files = existsSync(join(root, dir)) ? readdirSync(join(root, dir)).filter((file) => /^\d{4}_.*\.sql$/.test(file)).sort() : []
  return { dir, files: files.map((name) => ({ name, sql: readFileSync(join(root, dir, name), 'utf8') })) }
}

const listed = (names: string[]) => (names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`)

/** How the queries call each field, as the migrations write it: `"order"` needs its quotes. */
function columnsOf({ files }: Migrations, table: string, fields: string[]): { name(field: string): string; list: string } {
  const ofTable = new RegExp(String.raw`\b(?:create|alter)\s+table\s+(?:if\s+(?:not\s+)?exists\s+)?(?:only\s+)?"?${table}"?\s`, 'i')
  const written = files.flatMap(({ sql }) => sql.replace(/--[^\n]*/g, '').split(';')).filter((statement) => ofTable.test(statement)).join('\n')
  const name = (field: string) => (written.includes(`"${field}"`) ? `"${field}"` : field)
  // A field that no migration mentions is filled in by a query or by the code, so its name would not be a column.
  return { name, list: fields.every((field) => new RegExp(String.raw`\b${field}\b`).test(written)) ? fields.map(name).join(', ') : '*' }
}

/** The fields the migrations keep now, or null when none does. */
function keptFields({ files }: Migrations, table: string): string[] | null {
  const made = new RegExp(String.raw`\balter\s+table\s+(?:only\s+)?"?${table}"?\s[^;]*?\bfellow_search_text\s*\(([^)]*)\)`, 'gi')
  const last = files.flatMap(({ sql }) => [...sql.replace(/--[^\n]*/g, '').matchAll(made)]).at(-1)
  return last ? last[1]!.split(',').map((name) => name.trim().replace(/"/g, '')) : null
}

/** The migration that makes the database keep `fields`, or null when the last one already does. */
function searchMigration({ dir, files }: Migrations, n: ResourceNames, fields: string[], before: string[] | null, included: string[], column: (field: string) => string): PlannedFile | null {
  if (before && Bun.deepEquals(before, fields)) return null
  const number = String(files.length === 0 ? 1 : Number(files.at(-1)!.name.slice(0, 4)) + 1).padStart(4, '0')
  const suffix = `search_${n.table}${before ? `_by_${fields.join('_')}`.slice(0, 80) : ''}`
  const what = `Search of ${n.module}.${n.entity} by ${listed(fields)}`
  const vacuum = `-- After the commit, so that the search reads the index without the table from the start.\n-- fellow:vacuum ${n.table}`
  return {
    path: `${dir}/${number}_${suffix}.sql`,
    content: before
      ? `-- ${what}, and no longer by ${listed(before)}.
-- It rewrites the table, which stays locked meanwhile: on a large one, migrate at a quiet hour. PostgreSQL 17 or newer.
alter table ${n.table} alter column search_text set expression as (fellow_search_text(${fields.map(column).join(', ')}));

${vacuum}
`
      : `-- ${what}, without accents or capital letters.
-- PostgreSQL keeps the column. Adding it rewrites the table, which stays locked meanwhile: on a large one, migrate at a
-- quiet hour.
alter table ${n.table}
  add column search_text text collate "C" generated always as (fellow_search_text(${fields.map(column).join(', ')})) stored;

create index ${n.table.slice(0, 52)}_search_idx on ${n.table} (tenant_id, search_text) include (${included.join(', ')});

${vacuum}
`,
  }
}

/** The entity with `search: [...]`. Null when it already says so, or when it cannot be placed (and a note says it). */
function declareSearch(root: string, file: string, fields: string[], declared: readonly string[] | undefined, notes: Diagnostic[]): PlannedFile | null {
  if (declared && Bun.deepEquals([...declared], fields)) return null
  const current = readFileSync(join(root, file), 'utf8')
  const search = `search: [${fields.map((name) => `'${name}'`).join(', ')}]`
  const start = current.indexOf('defineEntity({')
  const [head, call] = [current.slice(0, start), current.slice(start)]
  const edited = declared ? call.replace(/\bsearch:\s*\[[^\]]*\]/, search) : call.replace(/\bschema(?::\s*[\w$.]+)?(?=\s*[,}])/, (schema) => `${schema}, ${search}`)
  if (start < 0 || edited === call) {
    notes.push({ id: 'FW-GEN-002', severity: 'warning', rule: 'entity-search-updated', file, message: 'Could not declare the search in the entity automatically.', suggestion: `Add \`${search}\` to defineEntity in ${file}.` })
    return null
  }
  return { path: file, content: head + edited, intent: 'update' }
}

function searchFiles(n: ResourceNames, fields: string[], columns: string, permission: string, dated: boolean, activateInTests: boolean): PlannedFile[] {
  const base = `modules/${n.module}`
  const route = `${n.module}.${n.entities}.search`
  const [first] = fields as [string]
  const order = dated ? 'created_at desc, id' : 'search_text, id'
  return [
    {
      path: `${base}/services/${n.entities}.search.ts`,
      content: `import { sql, useTenant } from '@fellowframework/core'
import type { ${n.Entity} } from '../entities/${n.entity}'

// \`search_text\` holds ${listed(fields)} without accents or capital letters, up to 600 characters. PostgreSQL keeps it
// (\`fellow docs database\`, Search). To search by other fields, change \`search\` in the entity and run make:search again.${columns === '*' ? '' : `
// The queries name the columns, so that text is not read with every row. In a list with \`select *\`, name them too.`}

/** ${pascal(n.entities)} with every word of \`text\`, in any order and in any part of it.${dated ? ' The most recent come first.' : ''} */
export async function search${n.Entities}(text: string, page: { limit: number; offset: number }): Promise<${n.Entity}[]> {
  // The index has all that the inner query reads, so only the rows of one page come from the table. A filter of yours
  // goes in the inner query, before the limit. \`(select fellow_words(...))\` runs once, and not for every row.
  return sql<${n.Entity}>\`
    select ${columns} from ${n.table}
    where tenant_id = \${useTenant()} and id in (
      select id from ${n.table}
      where tenant_id = \${useTenant()} and search_text like all ((select fellow_words(\${text}))::text[])
      order by ${order}
      limit \${page.limit} offset \${page.offset}
    )
    order by ${order}\`
}

/** ${pascal(n.entities)} whose ${words(first)} starts with \`text\`, in alphabetical order: for a field that completes what is typed. */
export async function complete${n.Entities}(text: string, page: { limit: number; offset: number }): Promise<${n.Entity}[]> {
  return sql<${n.Entity}>\`
    select ${columns} from ${n.table}
    where tenant_id = \${useTenant()} and search_text >= fellow_fold(\${text}) and search_text < fellow_fold(\${text}) || chr(1114111)
    order by search_text, id
    limit \${page.limit} offset \${page.offset}\`
}
`,
    },
    {
      path: `${base}/routes/${n.entities}.search.ts`,
      content: `import { defineRoute, z } from '@fellowframework/core'
import { ${n.entityVar}Schema } from '../entities/${n.entity}'
import { complete${n.Entities}, search${n.Entities} } from '../services/${n.entities}.search'

export default defineRoute({
  id: '${route}',
  method: 'GET',
  path: '/api/${n.module}/${n.entities}/search',
  summary: 'Search ${words(n.entities)} by ${listed(fields.map(words))}',
  input: {
    query: z.object({
      q: z.string().trim().max(100).default(''),
      match: z.enum(['words', 'start']).default('words').describe('words: every word, anywhere. start: the beginning of the ${words(first)}, to complete what is typed.'),
      limit: z.coerce.number().int().min(1).max(100).default(20),
      offset: z.coerce.number().int().min(0).default(0),
    }),
  },
  output: z.object({ items: z.array(${n.entityVar}Schema) }),
  access: { permission: '${permission}' },
  tenant: 'required',
  handler: async ({ input: { query } }) => ({ items: await (query.match === 'start' ? complete${n.Entities} : search${n.Entities})(query.q, query) }),
})
`,
    },
    {
      path: `${base}/tests/${n.entities}.search.test.ts`,
      content: `import { afterAll, beforeAll, expect, test } from 'bun:test'
import { runAsTenant } from '@fellowframework/core'
import { createTestApp, testIdentity, type TestApp } from '@fellowframework/core/testing'
import ${n.entityVar}Factory from '../factories/${n.entity}'

let app: TestApp
beforeAll(async () => {
  app = await createTestApp({ migrate: true })
})
afterAll(() => app.close())

async function reader() {
  const identity = testIdentity({ permissions: ['${permission}'] })
${activateInTests ? `  await app.activate(identity.tenantId!, '${n.module}')\n` : ''}  return identity
}

test('${route} finds what people type, in their tenant only', async () => {
  const [here, elsewhere] = [await reader(), await reader()]
  await runAsTenant(here.tenantId!, async () => {
    for (const ${first} of ['São João', '100%']) await ${n.entityVar}Factory.create({ ${first} })
  })
  const find = async (q: string, match = 'words', identity = here) => {
    const { body } = await app.call('${route}', { identity, query: { q, match } })
    return body.items.map((item: { ${first}: string }) => item.${first}).sort()
  }

  expect(await find('joao')).toEqual(['São João'])
  expect(await find('JOÃO sao')).toEqual(['São João'])
  // What was typed is text, and not a pattern: % only finds a %.
  expect(await find('%')).toEqual(['100%'])
  expect(await find('')).toEqual(['100%', 'São João'])
  expect(await find('sao', 'start')).toEqual(['São João'])
  expect(await find('joao', 'start')).toEqual([])
  expect(await find('joao', 'words', elsewhere)).toEqual([])
})
`,
    },
  ]
}

/**
 * When the fields change, the files change with them only while they are as the generator wrote them. The ones somebody
 * edited stay: the queries do not name the fields, so they still work.
 */
function keepEdited(root: string, planned: PlannedFile[], earlier: PlannedFile[], notes: Diagnostic[]): PlannedFile[] {
  return planned.flatMap((file, index) => {
    const path = join(root, file.path)
    const current = existsSync(path) ? readFileSync(path, 'utf8') : null
    if (current === null || current === file.content) return [file]
    if (current === earlier[index]!.content) return [{ ...file, intent: 'update' as const }]
    notes.push({ id: 'FW-GEN-002', severity: 'warning', rule: 'generator-keeps-edited-files', file: file.path, message: 'This file was edited, so it stays as it is.', suggestion: 'Check whether it still says what the search looks at.' })
    return []
  })
}

export const searchGeneratorCommands: Command[] = [
  {
    name: 'make:search',
    summary: 'Search an entity by its text fields: declares `search` in the entity and writes the column and index PostgreSQL keeps, the queries, the route and its test. "joao" finds "João", under row-level security.',
    usage: 'fellow make:search <module>.<entity> [--fields title,summary] [--permission <module>.<...>]',
    options: [
      { name: 'fields', type: 'string', description: 'Text fields to search by, the one people start typing first. Default: `search` of the entity. With other fields than before, writes a migration that changes the column.' },
      { name: 'permission', type: 'string', description: 'A permission the module already declares in module.ts, instead of <module>.<entity>.read.' },
      ...GENERATOR_OPTIONS,
    ],
    mutates: true,
    async run(context) {
      const n = resourceNames(requireArg(context, 0, 'module.entity'), { root: context.root })
      const reference = `${n.module}.${n.entity}`
      requireModule(context, n.module)
      const file = `modules/${n.module}/entities/${n.entity}.ts`
      const entity = await loadEntity(context.root, file, reference)
      const known = fieldsOf(entity.schema)
      if (!known) throw new UsageError(`The schema of ${reference} is not a \`z.object\`, so its fields cannot be read. Write the column by hand (\`fellow docs database\`, Search).`)
      const { all, text } = known
      const fields = [...new Set(typeof context.flags.fields === 'string' ? context.flags.fields.split(',').map((name) => name.trim()) : (entity.search ?? []))]
      const choices = `Text fields of ${reference}: ${text.join(', ') || 'none'}.`
      if (fields.length === 0) throw new UsageError(`Say which fields people search by, the one they start typing first: --fields ${text.slice(0, 2).join(',') || 'name'}. ${choices}`)
      const wrong = fields.filter((name) => !text.includes(name))
      if (wrong.length > 0) throw new UsageError(`--fields takes the names of text fields, and ${listed(wrong)} ${wrong.length > 1 ? 'are' : 'is'} not. ${choices}`)
      if (!all.includes('id')) throw new UsageError(`${reference} has no \`id\`, which the search needs to read one page of rows.`)
      const migrations = migrationsOf(context.root, n.module)
      const created = migrations.files.find(({ sql }) => analyzeMigration(sql).creates.includes(n.table))
      if (!created) throw new UsageError(`No migration of module "${n.module}" creates table "${n.table}", so its columns are not known.`)
      if (!analyzeMigration(created.sql).tenantTables.includes(n.table)) {
        throw new UsageError(`Table "${n.table}" has no tenant_id, and make:search writes queries for one tenant. \`fellow docs database\` (Search) has the column and the queries to write by hand.`)
      }
      const dated = all.includes('created_at')
      const permission = String(context.flags.permission ?? `${reference}.read`)
      const notes: Diagnostic[] = []
      let manifest: PlannedFile | null = null
      if (context.flags.permission === undefined) manifest = addPermissions(context, n.module, { [permission]: `Read ${words(n.entities)}` }, notes)
      else await requireDeclaredPermission(context, n.module, permission)
      const declared = declareSearch(context.root, file, fields, entity.search, notes)
      const before = keptFields(migrations, n.table)
      const columns = columnsOf(migrations, n.table, all)
      const migration = searchMigration(migrations, n, fields, before, dated ? ['created_at', 'id'] : ['id'], columns.name)
      const factory = existsSync(join(context.root, `modules/${n.module}/factories/${n.entity}.ts`)) ? null : factoryFile(n, inferFieldsFromEntity(join(context.root, file)))
      const write = (by: string[]) => searchFiles(n, by, columns.list, permission, dated, needsModuleActivationInTest(context.root, n.module))
      const files = before ? keepEdited(context.root, write(fields), write(before), notes) : write(fields)
      return executePlan(context, [declared, manifest, migration, factory, ...files].filter((planned) => planned !== null), notes)
    },
  },
]
