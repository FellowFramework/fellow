import type { z } from 'zod'

// Browser-safe: no runtime imports. Delivery lives in event.ts (server only).

export interface EventDefinition<S extends z.ZodType = z.ZodType> {
  /** `<module>.<entity>.<fact>`, past tense, e.g. `records.document.created`. */
  name: string
  /** Schema version. Bump on any incompatible payload change. */
  version: number
  payload: S
}

/** Declares a typed, versioned event. */
export function defineEvent<S extends z.ZodType>(definition: EventDefinition<S>): EventDefinition<S> {
  return definition
}
