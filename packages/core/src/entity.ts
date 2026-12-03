import type { z } from 'zod'

export interface EntityDefinition<S extends z.ZodType = z.ZodType> {
  /** `<module>.<entity>`, e.g. `records.document`. */
  name: string
  /** Table owned by the module. Must be prefixed with the module id. */
  table: string
  /** Shape exposed by the module. `tenant_id` is intentionally not part of it. */
  schema: S
}

/** Declares an entity: the link between a module, its table and its public schema. */
export function defineEntity<S extends z.ZodType>(definition: EntityDefinition<S>): EntityDefinition<S> {
  return definition
}
