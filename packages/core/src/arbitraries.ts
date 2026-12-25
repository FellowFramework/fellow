// From the JSON Schema of a contract to values that satisfy it (ADR 0051). fast-check draws, shrinks and repeats them.
// What JSON Schema cannot say (a refinement, a check digit) is settled by the contract itself, which filters the values.

export interface Arbitrary<T> {
  map<U>(change: (value: T) => U): Arbitrary<U>
  filter(accept: (value: T) => boolean): Arbitrary<T>
}

interface Bounds {
  minLength?: number
  maxLength?: number
}

/** What a finished run says. */
export interface RunDetails<T> {
  failed: boolean
  interrupted: boolean
  numRuns: number
  seed: number
  counterexample: T | null
  counterexamplePath: string | null
  errorInstance: unknown
}

/** The part of fast-check 5 used here. The package is optional, and an import of its types would break projects without it. */
export interface FastCheck {
  constant<T>(value: T): Arbitrary<T>
  constantFrom<T>(...values: T[]): Arbitrary<T>
  boolean(): Arbitrary<boolean>
  integer(options?: { min?: number; max?: number }): Arbitrary<number>
  double(options?: { min?: number; max?: number; minExcluded?: boolean; maxExcluded?: boolean; noNaN?: boolean; noDefaultInfinity?: boolean }): Arbitrary<number>
  string(options?: Bounds & { unit?: 'grapheme' | 'grapheme-ascii' | 'binary' }): Arbitrary<string>
  stringMatching(pattern: RegExp): Arbitrary<string>
  uuid(): Arbitrary<string>
  ipV4(): Arbitrary<string>
  ipV6(): Arbitrary<string>
  date(options?: { min?: Date; max?: Date; noInvalidDate?: boolean }): Arbitrary<Date>
  jsonValue(): Arbitrary<unknown>
  array<T>(item: Arbitrary<T>, options?: Bounds): Arbitrary<T[]>
  uniqueArray<T>(item: Arbitrary<T>, options?: Bounds & { selector?: (value: T) => unknown }): Arbitrary<T[]>
  tuple<T extends unknown[]>(...items: { [K in keyof T]: Arbitrary<T[K]> }): Arbitrary<T>
  record(model: Record<string, Arbitrary<unknown>>, options?: { requiredKeys?: string[]; noNullPrototype?: boolean }): Arbitrary<Record<string, unknown>>
  dictionary(key: Arbitrary<string>, value: Arbitrary<unknown>, options?: { minKeys?: number; maxKeys?: number; noNullPrototype?: boolean }): Arbitrary<Record<string, unknown>>
  oneof<T>(...options: (Arbitrary<T> | { arbitrary: Arbitrary<T>; weight: number })[]): Arbitrary<T>
  sample<T>(arbitrary: Arbitrary<T>, options: { numRuns: number; seed: number }): Promise<T[]>
  property<T>(arbitrary: Arbitrary<T>, check: (value: T) => void | Promise<void>): unknown
  assert(property: unknown, options: Record<string, unknown>): Promise<void>
  interruptAfterTimeLimit(ms: number): unknown
}

export type JsonSchema = Record<string, any>

/** A schema this file cannot build values for. */
export class Unsupported extends Error {}

/** Deeper than this, a recursive schema takes its shortest form. */
const DEPTH = 3

const day = (date: Date) => date.toISOString().slice(0, 10)

/** The part of `root` a `$ref` points to. */
function referred(root: JsonSchema, reference: string): JsonSchema {
  if (reference === '#') return root
  let found: any = root
  for (const part of reference.replace(/^#\//, '').split('/')) found = found?.[decodeURIComponent(part).replaceAll('~1', '/').replaceAll('~0', '~')]
  if (!found) throw new Unsupported(`${reference} is not in the schema`)
  return found
}

export interface ArbitraryOptions {
  /** Values by property name, for what a schema cannot say: the id of a row that exists, a number with check digits. */
  values?: Record<string, unknown>
  /** Use `values` every time, and not only most of the time. */
  always?: boolean
}

/** Values that satisfy `root`, as far as JSON Schema can say. Throws `Unsupported` with the reason. */
export function arbitraryOf(fc: FastCheck, root: JsonSchema, options: ArbitraryOptions = {}): Arbitrary<unknown> {
  const values = options.values ?? {}

  const target = (reference: string) => referred(root, reference)
  const recursive = (schema: JsonSchema | undefined): boolean => !!schema && typeof schema === 'object' && JSON.stringify(schema).includes('"$ref"')

  /** Text as people and attackers write it: plain, accented, emoji, control characters, and exactly as long as allowed. */
  const text = ({ minLength = 0, maxLength }: Bounds): Arbitrary<string> => {
    const bounds = { minLength, ...(maxLength !== undefined && { maxLength }) }
    // Without a limit in the contract, 300 characters say whether the column has one.
    const longest = Math.max(minLength, Math.min(maxLength ?? 300, 10_000))
    return fc.oneof<string>(
      { weight: 4, arbitrary: fc.string(bounds) },
      { weight: 3, arbitrary: fc.string({ ...bounds, unit: 'grapheme' }) },
      { weight: 1, arbitrary: fc.string({ ...bounds, unit: 'binary' }) },
      { weight: 1, arbitrary: fc.constant('x'.repeat(longest)) },
    )
  }

  // Names under `.example` belong to nobody (RFC 2606): no message or request made with them reaches a stranger.
  const word = fc.stringMatching(/^[a-z][a-z0-9]{0,9}$/)
  const dates = () =>
    fc.oneof<Date>(
      { weight: 4, arbitrary: fc.date({ min: new Date('1990-01-01T00:00:00Z'), max: new Date('2060-12-31T23:59:59Z'), noInvalidDate: true }) },
      { weight: 1, arbitrary: fc.date({ min: new Date('0001-01-01T00:00:00Z'), max: new Date('9999-12-31T23:59:59Z'), noInvalidDate: true }) },
    )
  const formats: Record<string, () => Arbitrary<string>> = {
    uuid: () => fc.uuid(),
    email: () => fc.tuple<[string, string]>(word, word).map(([name, host]) => `${name}@${host}.example`),
    uri: () => fc.tuple<[string, string]>(word, word).map(([host, path]) => `https://${host}.example/${path}`),
    hostname: () => word.map((name) => `${name}.example`),
    date: () => dates().map(day),
    'date-time': () => dates().map((date) => date.toISOString()),
    time: () => dates().map((date) => date.toISOString().slice(11, 19)),
    ipv4: () => fc.ipV4(),
    ipv6: () => fc.ipV6(),
  }

  const string = (schema: JsonSchema): Arbitrary<string> => {
    if (schema.contentEncoding === 'binary' || schema.format === 'binary') throw new Unsupported('takes a file')
    const known = schema.format ? formats[schema.format as string] : undefined
    if (known) return known()
    const patterns = [schema.pattern, ...(schema.allOf ?? []).map((part: JsonSchema) => part.pattern)].filter((pattern): pattern is string => typeof pattern === 'string')
    if (patterns.length === 0) return text(schema)
    try {
      return fc.stringMatching(new RegExp(patterns[0]!, 'u'))
    } catch {
      try {
        return fc.stringMatching(new RegExp(patterns[0]!))
      } catch {
        throw new Unsupported(`no text can be drawn for the pattern ${patterns[0]}`)
      }
    }
  }

  const number = (schema: JsonSchema, whole: boolean): Arbitrary<number> => {
    const step = typeof schema.multipleOf === 'number' ? schema.multipleOf : undefined
    const low = schema.minimum ?? schema.exclusiveMinimum
    const high = schema.maximum ?? schema.exclusiveMaximum
    const least = Number.MIN_SAFE_INTEGER
    const most = Number.MAX_SAFE_INTEGER
    if (step || whole) {
      const unit = step ?? 1
      // Counted in steps, so every value is a multiple; the contract refuses an excluded bound.
      const min = low === undefined ? (step ? -1_000_000 : least) : Math.ceil(low / unit)
      const max = high === undefined ? (step ? 1_000_000 : most) : Math.floor(high / unit)
      if (min > max) throw new Unsupported('no number fits its limits')
      const decimals = (String(unit).split('.')[1] ?? '').length
      return fc.integer({ min: Math.max(min, least), max: Math.min(max, most) }).map((count) => Number((count * unit).toFixed(decimals)))
    }
    return fc.double({
      noNaN: true,
      noDefaultInfinity: true,
      ...(low !== undefined && { min: low, minExcluded: schema.minimum === undefined }),
      ...(high !== undefined && { max: high, maxExcluded: schema.maximum === undefined }),
    })
  }

  const named = (name: string, build: () => Arbitrary<unknown>): Arbitrary<unknown> => {
    if (!Object.hasOwn(values, name)) return build()
    const given = fc.constant(values[name])
    if (options.always) return given
    try {
      // Mostly the row that exists, sometimes one that does not: both are answers of the contract.
      return fc.oneof<unknown>({ weight: 4, arbitrary: given }, { weight: 1, arbitrary: build() })
    } catch (cause) {
      if (cause instanceof Unsupported) return given
      throw cause
    }
  }

  const object = (schema: JsonSchema, depth: number): Arbitrary<unknown> => {
    const required = new Set<string>(schema.required ?? [])
    const model: Record<string, Arbitrary<unknown>> = {}
    for (const [name, property] of Object.entries((schema.properties ?? {}) as Record<string, JsonSchema>)) {
      if (depth >= DEPTH && !required.has(name) && recursive(property)) continue
      try {
        model[name] = named(name, () => build(property, depth))
      } catch (cause) {
        if (!(cause instanceof Unsupported)) throw cause
        // An optional property that cannot be drawn stays out; a required one leaves nothing to send.
        if (required.has(name)) throw new Unsupported(`${name}: ${cause.message}`)
      }
    }
    const fields = fc.record(model, { requiredKeys: Object.keys(model).filter((name) => required.has(name)), noNullPrototype: true })
    const others = schema.additionalProperties
    if (!others || typeof others !== 'object' || Object.keys(others).length === 0) return fields
    const extra = fc.dictionary(schema.propertyNames ? (build(schema.propertyNames, depth) as Arbitrary<string>) : word, build(others, depth), { maxKeys: 5, noNullPrototype: true })
    return Object.keys(model).length === 0 ? extra : fc.tuple<[Record<string, unknown>, Record<string, unknown>]>(extra, fields).map(([free, known]) => ({ ...free, ...known }))
  }

  const array = (schema: JsonSchema, depth: number): Arbitrary<unknown> => {
    if (Array.isArray(schema.prefixItems)) return fc.tuple<unknown[]>(...schema.prefixItems.map((item: JsonSchema) => build(item, depth)))
    const minLength = schema.minItems ?? 0
    if (depth >= DEPTH && minLength === 0 && recursive(schema.items)) return fc.constant([])
    const bounds = { minLength, ...(schema.maxItems !== undefined && { maxLength: schema.maxItems as number }) }
    const item = build(schema.items ?? {}, depth)
    return schema.uniqueItems ? fc.uniqueArray(item, { ...bounds, selector: (value) => JSON.stringify(value) }) : fc.array(item, bounds)
  }

  /** One schema out of several that must all hold. */
  const merge = (schemas: JsonSchema[]): JsonSchema =>
    schemas.reduce<JsonSchema>((all, part) => {
      const next = part.$ref ? { ...target(part.$ref), ...part, $ref: undefined } : part
      const properties = { ...all.properties }
      for (const [name, property] of Object.entries((next.properties ?? {}) as Record<string, JsonSchema>)) {
        properties[name] = properties[name] ? merge([properties[name], property]) : property
      }
      return {
        ...all,
        ...next,
        ...((all.properties || next.properties) && { properties }),
        ...((all.required || next.required) && { required: [...new Set([...(all.required ?? []), ...(next.required ?? [])])] }),
        ...(all.minimum !== undefined && next.minimum !== undefined && { minimum: Math.max(all.minimum, next.minimum) }),
        ...(all.maximum !== undefined && next.maximum !== undefined && { maximum: Math.min(all.maximum, next.maximum) }),
      }
    }, {})

  const build = (schema: JsonSchema | boolean, depth: number): Arbitrary<unknown> => {
    if (schema === false) throw new Unsupported('accepts no value')
    if (schema === true || Object.keys(schema).length === 0) return fc.jsonValue()
    if (schema.$ref) {
      if (depth > DEPTH * 2) throw new Unsupported('is recursive and never ends')
      return build(target(schema.$ref), depth + 1)
    }
    if ('const' in schema) return fc.constant(schema.const)
    if (Array.isArray(schema.enum)) return fc.constantFrom(...schema.enum)
    const options = schema.anyOf ?? schema.oneOf
    if (Array.isArray(options)) {
      const base = { ...schema, anyOf: undefined, oneOf: undefined }
      const reasons: string[] = []
      const possible = options.flatMap((option: JsonSchema) => {
        try {
          return [build(schema.properties ? merge([base, option]) : option, depth)]
        } catch (cause) {
          if (!(cause instanceof Unsupported)) throw cause
          reasons.push(cause.message)
          return []
        }
      })
      if (possible.length === 0) throw new Unsupported(reasons[0] ?? 'accepts no value')
      return possible.length === 1 ? possible[0]! : fc.oneof(...possible)
    }
    if (Array.isArray(schema.allOf) && !schema.pattern && schema.type !== 'string') return build(merge([{ ...schema, allOf: undefined }, ...schema.allOf]), depth)
    if (Array.isArray(schema.type)) return fc.oneof(...schema.type.map((type: string) => build({ ...schema, type }, depth)))
    switch (schema.type) {
      case 'string':
        return string(schema)
      case 'integer':
        return number(schema, true)
      case 'number':
        return number(schema, false)
      case 'boolean':
        return fc.boolean()
      case 'null':
        return fc.constant(null)
      case 'array':
        return array(schema, depth)
      case 'object':
        return object(schema, depth)
      default:
        if (schema.properties) return object(schema, depth)
        if (schema.items || schema.prefixItems) return array(schema, depth)
        return fc.jsonValue()
    }
  }

  return build(root, 0)
}

const LONGEST = 10_000

/** What people type that code forgets: quotes, accents, markup, the wildcards of `like`, an emoji. */
const AWKWARD = `O'Neill "ção" <b>&amp;</b> 100%_\\ 🙂`

/** The limits of one value: where handlers fail most, and too rare to wait for by chance. */
function limitsOf(root: JsonSchema, schema: JsonSchema, depth = 0): unknown[] {
  if (depth > DEPTH || typeof schema !== 'object') return []
  if (schema.$ref) return limitsOf(root, referred(root, schema.$ref), depth + 1)
  if ('const' in schema) return [schema.const]
  if (Array.isArray(schema.enum)) return schema.enum.slice(0, 10)
  const options = schema.anyOf ?? schema.oneOf ?? (Array.isArray(schema.type) ? schema.type.map((type: string) => ({ ...schema, type })) : undefined)
  if (options) return options.flatMap((option: JsonSchema) => limitsOf(root, option, depth + 1))
  switch (schema.type) {
    case 'string': {
      if (schema.format === 'date') return ['0001-01-01', '2024-02-29', '9999-12-31']
      if (schema.format === 'date-time') return ['0001-01-01T00:00:00.000Z', '9999-12-31T23:59:59.999Z']
      if (schema.format || schema.pattern || schema.allOf || schema.contentEncoding) return []
      const least: number = schema.minLength ?? 0
      const most: number = Math.max(least, Math.min(schema.maxLength ?? 300, LONGEST))
      return ['x'.repeat(least), ' '.repeat(Math.max(least, 1)), 'x'.repeat(most), ...[AWKWARD, 'a\u0000b'].map((text) => text.padEnd(least, 'x').slice(0, most))]
    }
    case 'integer':
    case 'number':
      return [schema.minimum ?? schema.exclusiveMinimum ?? -1, 0, 1, schema.maximum ?? schema.exclusiveMaximum ?? Number.MAX_SAFE_INTEGER]
    case 'boolean':
      return [true, false]
    case 'null':
      return [null]
    case 'array':
      return schema.minItems ? [] : [[]]
    default:
      return []
  }
}

/** `value` with one field at a time at each of its limits, or left out. The contract still has to accept each one. */
export function edgeVariants(root: JsonSchema, value: unknown, given: Record<string, unknown> = {}): unknown[] {
  const vary = (schema: JsonSchema, current: unknown, depth: number): unknown[] => {
    if (depth > DEPTH || typeof schema !== 'object') return []
    if (schema.$ref) return vary(referred(root, schema.$ref), current, depth + 1)
    if (schema.properties && current && typeof current === 'object' && !Array.isArray(current)) {
      const fields = current as Record<string, unknown>
      const required = new Set<string>(schema.required ?? [])
      return Object.entries(schema.properties as Record<string, JsonSchema>).flatMap(([name, property]) => {
        if (Object.hasOwn(given, name)) return []
        const { [name]: _, ...rest } = fields
        return [
          ...(Object.hasOwn(fields, name) && !required.has(name) ? [rest] : []),
          ...[...limitsOf(root, property), ...vary(property, fields[name], depth + 1)].map((other) => ({ ...fields, [name]: other })),
        ]
      })
    }
    if (schema.items && Array.isArray(current) && current.length > 0) {
      return [...limitsOf(root, schema.items), ...vary(schema.items, current[0], depth + 1)].map((item) => [item, ...current.slice(1)])
    }
    return []
  }
  return root.properties ? vary(root, value, 0) : [...limitsOf(root, root), ...vary(root, value, 0)]
}

/** `value` with one thing wrong at a time: a property missing, a property of another type, not even an object. */
export function brokenVariants(schema: JsonSchema, value: unknown): { what: string; value: unknown }[] {
  const wrong: unknown[] = [null, {}, [], 'not what was asked for', -1.5, true]
  if (!value || typeof value !== 'object' || Array.isArray(value)) return wrong.map((other) => ({ what: `${JSON.stringify(other)} instead of the value`, value: other }))
  const variants = [null, [], 'not an object'].map((other): { what: string; value: unknown } => ({ what: `${JSON.stringify(other)} instead of an object`, value: other }))
  const fields = value as Record<string, unknown>
  for (const name of Object.keys(schema.properties ?? fields)) {
    if (Object.hasOwn(fields, name)) {
      const { [name]: _, ...rest } = fields
      variants.push({ what: `without ${name}`, value: rest })
    }
    for (const other of wrong) variants.push({ what: `${name} as ${JSON.stringify(other)}`, value: { ...fields, [name]: other } })
  }
  return variants
}
