import type { z } from 'zod'
import { useTenant } from './context'
import { query } from './db'
import type { EntityDefinition } from './entity'

const IDENT = /^[a-z_][a-z0-9_]*$/

export interface FactoryContext {
  /** 1-based counter, per factory. Deterministic: use it instead of random values. */
  sequence: number
}

export interface Factory<S extends z.ZodType, A extends Record<string, unknown>> {
  /** Builds attributes without touching the database. */
  make(overrides?: Partial<A>): A
  /** Inserts a row for the current tenant and returns it, parsed by the entity schema. */
  create(overrides?: Partial<A>): Promise<z.output<S>>
  createMany(count: number, overrides?: Partial<A> | ((index: number) => Partial<A>)): Promise<z.output<S>[]>
  /** Restarts the sequence (for tests that assert on generated values). */
  restart(): void
}

/**
 * Test data for an entity. Attributes are deterministic (driven by `sequence`), and rows are
 * always created inside the current tenant, so factories never produce cross-tenant data.
 */
export function defineFactory<S extends z.ZodType, A extends Record<string, unknown>>(
  entity: EntityDefinition<S>,
  attributes: (context: FactoryContext) => A,
): Factory<S, A> {
  let sequence = 0
  const make = (overrides: Partial<A> = {}) => ({ ...attributes({ sequence: ++sequence }), ...overrides }) as A
  const create = async (overrides: Partial<A> = {}) => {
    const row = { ...make(overrides), tenant_id: useTenant() } as Record<string, unknown>
    const columns = Object.keys(row)
    for (const name of [entity.table, ...columns]) if (!IDENT.test(name)) throw new Error(`Invalid identifier "${name}"`)
    const placeholders = columns.map((_, index) => `$${index + 1}`).join(', ')
    const [created] = await query(
      `insert into ${entity.table} (${columns.join(', ')}) values (${placeholders}) returning *`,
      columns.map((column) => row[column]),
    )
    return entity.schema.parse(created) as z.output<S>
  }
  return {
    make,
    create,
    async createMany(count, overrides) {
      const out: z.output<S>[] = []
      for (let index = 0; index < count; index++) {
        out.push(await create(typeof overrides === 'function' ? overrides(index) : overrides))
      }
      return out
    },
    restart() {
      sequence = 0
    },
  }
}
