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

/** Parses `<module>.<entity>` into every name the generators need. */
export function resourceNames(reference: string): ResourceNames {
  const [module, entity, ...rest] = reference.split('.')
  if (!module || !entity || rest.length > 0) throw new UsageError(`Expected <module>.<entity>, got "${reference}".`)
  assertIdentifier(module, 'Module')
  assertIdentifier(entity, 'Entity')
  const entities = plural(entity)
  return { module, entity, entities, table: `${module}_${entities}`, Entity: pascal(entity), Entities: pascal(entities), entityVar: camel(entity) }
}

export type FieldType = 'string' | 'text' | 'int' | 'number' | 'bool' | 'uuid' | 'timestamp'

export interface Field {
  name: string
  type: FieldType
  nullable: boolean
}

export const FIELD_TYPES: Record<FieldType, { sql: string; zod: string; input: string; sample: string }> = {
  string: { sql: 'text', zod: 'z.string().min(1).max(255)', input: 'z.string().min(1).max(255)', sample: `'Sample'` },
  text: { sql: 'text', zod: 'z.string()', input: 'z.string()', sample: `'Sample text'` },
  int: { sql: 'integer', zod: 'z.int()', input: 'z.int()', sample: '1' },
  number: { sql: 'double precision', zod: 'z.number()', input: 'z.number()', sample: '1.5' },
  bool: { sql: 'boolean', zod: 'z.boolean()', input: 'z.boolean()', sample: 'true' },
  uuid: { sql: 'uuid', zod: 'z.uuid()', input: 'z.uuid()', sample: `'3f2b0c7e-8a41-4c5d-9e6f-1a2b3c4d5e6f'` },
  timestamp: { sql: 'timestamptz', zod: 'z.date()', input: 'z.coerce.date()', sample: `'2026-01-01T00:00:00.000Z'` },
}

const RESERVED = new Set(['id', 'tenant_id', 'created_at', 'updated_at'])

/** Parses `title:string,notes:text?,priority:int`. A trailing `?` makes the field nullable. */
export function parseFields(spec: string | undefined): Field[] {
  if (!spec) return []
  return spec.split(',').map((part) => {
    const [rawName, rawType = 'string'] = part.trim().split(':')
    const nullable = rawType.endsWith('?')
    const type = (nullable ? rawType.slice(0, -1) : rawType) as FieldType
    const name = assertIdentifier(rawName ?? '', 'Field')
    if (RESERVED.has(name)) throw new UsageError(`Field "${name}" is managed by Fellow and cannot be declared.`)
    if (!(type in FIELD_TYPES)) throw new UsageError(`Unknown type "${type}" for field "${name}". Use: ${Object.keys(FIELD_TYPES).join(', ')}.`)
    return { name, type, nullable }
  })
}
