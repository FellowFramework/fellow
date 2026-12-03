import { useIdentity, type Identity } from './context'
import { errors } from './errors'

export type Ability<R> = (identity: Identity, resource: R) => boolean | Promise<boolean>

export interface PolicyDefinition<R, A extends string> {
  /** `<module>.<entity>`, e.g. `records.document`. */
  name: string
  abilities: Record<A, Ability<R>>
}

export interface Policy<R, A extends string> extends PolicyDefinition<R, A> {
  /** True when the identity may perform `ability` on `resource`. */
  can(ability: A, resource: R, identity?: Identity): Promise<boolean>
  /** Throws 403 `auth.forbidden` unless allowed. Defaults to the current identity. */
  authorize(ability: A, resource: R, identity?: Identity): Promise<void>
  /** Evaluates every ability, for presentation (`can.update` in page props). Never a substitute for `authorize`. */
  abilitiesFor(resource: R, identity?: Identity): Promise<Record<A, boolean>>
}

/**
 * Resource-level authorization. Route `access` answers "may this identity use the operation?";
 * a policy answers "may it act on this particular record?".
 */
export function definePolicy<R, A extends string>(definition: PolicyDefinition<R, A>): Policy<R, A> {
  const check = async (ability: A, resource: R, identity: Identity) => {
    const rule = definition.abilities[ability]
    return rule ? (await rule(identity, resource)) === true : false
  }
  return {
    ...definition,
    can: (ability, resource, identity) => check(ability, resource, identity ?? useIdentity()),
    async authorize(ability, resource, identity) {
      if (!(await check(ability, resource, identity ?? useIdentity()))) throw errors.forbidden(`${definition.name}.${ability}`)
    },
    async abilitiesFor(resource, identity) {
      const who = identity ?? useIdentity()
      const entries = await Promise.all(
        (Object.keys(definition.abilities) as A[]).map(async (ability) => [ability, await check(ability, resource, who)] as const),
      )
      return Object.fromEntries(entries) as Record<A, boolean>
    },
  }
}
