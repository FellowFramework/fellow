import type { z } from 'zod'

type Text<T> = { [K in keyof T]-?: [NonNullable<T[K]>] extends [string] ? K : never }[keyof T] & string

/** The names of the text fields of a schema. */
export type TextField<S extends z.ZodType> = unknown extends z.output<S> ? string : Text<z.output<S>>

export interface EntityDefinition<S extends z.ZodType = z.ZodType> {
  /** `<module>.<entity>`, e.g. `records.document`. */
  name: string
  /** Table owned by the module. Must be prefixed with the module id. */
  table: string
  /** Shape exposed by the module. `tenant_id` is intentionally not part of it. */
  schema: S
  /**
   * Text fields people search by, the one they start typing first. `fellow make:search <module>.<entity>` writes the
   * column, the index, the queries and the route; `fellow check` says when the database does not match (FW-ENTITY-003).
   * *Preview.*
   */
  search?: readonly TextField<S>[]
}

/** Declares an entity: the link between a module, its table and its public schema. */
export function defineEntity<S extends z.ZodType>(definition: EntityDefinition<S>): EntityDefinition<S> {
  return definition
}
