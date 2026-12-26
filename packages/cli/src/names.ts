import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { UsageError } from './runtime'

const IDENT = /^[a-z][a-z0-9_]*$/

export function assertIdentifier(value: string, what: string): string {
  if (!IDENT.test(value)) throw new UsageError(`${what} "${value}" must be lowercase snake_case (a-z, 0-9, _).`)
  return value
}

export function pascal(value: string): string {
  return value.split('_').map((part) => part.charAt(0).toUpperCase() + part.slice(1)).join('')
}

export function camel(value: string): string {
  const name = pascal(value)
  return name.charAt(0).toLowerCase() + name.slice(1)
}

export function plural(value: string): string {
  if (/[^aeiou]y$/.test(value)) return `${value.slice(0, -1)}ies`
  if (/(s|x|z|ch|sh)$/.test(value)) return `${value}es`
  return `${value}s`
}

export function words(value: string): string {
  return value.split('_').join(' ')
}

export interface ResourceNames {
  module: string
  entity: string
  entities: string
  table: string
  Entity: string
  Entities: string
  entityVar: string
}

/**
 * The table of `--table`: the module prefix is added when missing (`votacoes` → `reunioes_votacoes`), because every
 * table belongs to its module (`fellow docs database`).
 */
export function tableName(module: string, value: string): string {
  const name = value.startsWith(`${module}_`) ? value : `${module}_${value}`
  if (!IDENT.test(name) || name === `${module}_`) throw new UsageError(`Table "${value}" must be lowercase snake_case (a-z, 0-9, _).`)
  if (name.length > 63) throw new UsageError(`Table "${name}" has ${name.length} characters; PostgreSQL keeps only 63.`)
  return name
}

/** The table an existing entity file maps to (`table: '...'`), so later generators reuse a `--table` given before. */
function existingTable(root: string, module: string, entity: string): string | undefined {
  const file = join(root, 'modules', module, 'entities', `${entity}.ts`)
  return existsSync(file) ? /\btable:\s*'([a-z][a-z0-9_]*)'/.exec(readFileSync(file, 'utf8'))?.[1] : undefined
}

/**
 * Parses `<module>.<entity>` into every name the generators need. Names, paths and labels use the English plural
 * (`plural`); the table is `options.table` when given, else the one an existing entity of that name maps to, else
 * `<module>_<plural>`.
 */
export function resourceNames(reference: string, options: { table?: string; root?: string } = {}): ResourceNames {
  const [module, entity, ...rest] = reference.split('.')
  if (!module || !entity || rest.length > 0) throw new UsageError(`Expected <module>.<entity>, got "${reference}".`)
  assertIdentifier(module, 'Module')
  assertIdentifier(entity, 'Entity')
  const entities = plural(entity)
  const table = options.table !== undefined ? tableName(module, options.table) : ((options.root && existingTable(options.root, module, entity)) || `${module}_${entities}`)
  return { module, entity, entities, table, Entity: pascal(entity), Entities: pascal(entities), entityVar: camel(entity) }
}

export type FieldType = 'string' | 'text' | 'int' | 'number' | 'bool' | 'uuid' | 'timestamp' | 'strings' | 'uuids' | 'json'

export interface Field {
  name: string
  type: FieldType
  nullable: boolean
}

export const FIELD_TYPES: Record<FieldType, { sql: string; zod: string; input: string; sample: string }> = {
  string: { sql: 'text', zod: 'z.string().min(1).max(255)', input: 'z.string().trim().min(1).max(255)', sample: `'Sample'` },
  text: { sql: 'text', zod: 'z.string()', input: 'z.string()', sample: `'Sample text'` },
  int: { sql: 'integer', zod: 'z.int32()', input: 'z.int32()', sample: '1' },
  number: { sql: 'double precision', zod: 'z.number()', input: 'z.number()', sample: '1.5' },
  bool: { sql: 'boolean', zod: 'z.boolean()', input: 'z.boolean()', sample: 'true' },
  uuid: { sql: 'uuid', zod: 'z.uuid()', input: 'z.uuid()', sample: `'3f2b0c7e-8a41-4c5d-9e6f-1a2b3c4d5e6f'` },
  timestamp: { sql: 'timestamptz', zod: 'z.date()', input: 'z.coerce.date()', sample: `'2026-01-01T00:00:00.000Z'` },
  // Lists are PostgreSQL arrays; items are trimmed on input so a form can send "a, b" split on commas.
  strings: { sql: 'text[]', zod: 'z.array(z.string().min(1).max(255))', input: 'z.array(z.string().trim().min(1).max(255))', sample: `['Sample']` },
  uuids: { sql: 'uuid[]', zod: 'z.array(z.uuid())', input: 'z.array(z.string().trim().pipe(z.uuid()))', sample: `['3f2b0c7e-8a41-4c5d-9e6f-1a2b3c4d5e6f']` },
  // A JSON object or array (jsonb). Bare numbers and booleans are left out: the database driver cannot bind them to jsonb.
  json: { sql: 'jsonb', zod: 'z.union([z.record(z.string(), z.json()), z.array(z.json())])', input: 'z.union([z.record(z.string(), z.json()), z.array(z.json())])', sample: `{ key: 'value' }` },
}

/** What each field type stores, for help text. */
export const FIELD_TYPE_HELP = 'string, text, int, number, bool, uuid, timestamp; strings and uuids (lists: text[] and uuid[]); json (a JSON object or array: jsonb)'

const RESERVED = new Set(['id', 'tenant_id', 'created_at', 'updated_at'])
/** The words PostgreSQL 19 does not take as a column without quotes (`pg_get_keywords()`, categories R and T). */
const SQL_WORDS = new Set(
  `all analyse analyze and any array as asc asymmetric authorization binary both case cast check collate collation column concurrently
  constraint create cross current_catalog current_date current_role current_schema current_time current_timestamp current_user default
  deferrable desc distinct do else end except false fetch for foreign freeze from full grant group having ilike in initially inner
  intersect into is isnull join lateral leading left like limit localtime localtimestamp natural not notnull null offset on only or
  order outer overlaps placing primary references returning right select session_user similar some symmetric system_user table
  tablesample then to trailing true union unique user using variadic verbose when where window with`.split(/\s+/),
)

/** Parses `title:string,notes:text?,priority:int`. A trailing `?` makes the field nullable. */
export function parseFields(spec: string | undefined): Field[] {
  if (!spec) return []
  return spec.split(',').map((part) => {
    const [rawName, rawType = 'string'] = part.trim().split(':')
    const nullable = rawType.endsWith('?')
    const type = (nullable ? rawType.slice(0, -1) : rawType) as FieldType
    const name = assertIdentifier(rawName ?? '', 'Field')
    if (RESERVED.has(name)) throw new UsageError(`Field "${name}" is managed by Fellow and cannot be declared.`)
    if (SQL_WORDS.has(name)) throw new UsageError(`Field "${name}" is a reserved word of SQL: every query would have to write it between quotes. Use a name that says more, such as "${name}_name", "${name}_date" or "${name}_id".`)
    if (!(type in FIELD_TYPES)) throw new UsageError(`Unknown type "${type}" for field "${name}". Use: ${Object.keys(FIELD_TYPES).join(', ')}.`)
    return { name, type, nullable }
  })
}

/** How many letters have to change, enter or leave for one name to become the other. */
function edits(from: string, to: string): number {
  let row = Array.from({ length: to.length + 1 }, (_, column) => column)
  for (const [line, letter] of [...from].entries()) {
    const next = [line + 1]
    for (const [column, other] of [...to].entries()) next.push(Math.min(row[column]! + (letter === other ? 0 : 1), row[column + 1]! + 1, next[column]! + 1))
    row = next
  }
  return row[to.length]!
}

/** The name that was probably meant: the nearest one, at one letter, or at two when the name is long. */
export function nearestName(name: string, known: Iterable<string>): string | undefined {
  const near = [...known].map((other) => ({ other, distance: edits(other, name) })).filter(({ distance }) => distance > 0 && distance <= (name.length > 4 ? 2 : 1))
  return near.sort((a, b) => a.distance - b.distance)[0]?.other
}

/** An argument as a terminal takes it. */
export function shellQuote(value: string): string {
  if (/^[\w@%+=:,./-]+$/.test(value)) return value
  return value.includes("'") && !/["$`\\!]/.test(value) ? `"${value}"` : `'${value.replaceAll("'", "'\\''")}'`
}
