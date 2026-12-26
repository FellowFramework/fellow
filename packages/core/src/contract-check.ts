// Runs the routes of an app with values nobody chose and compares every answer with the contract (ADR 0051).
import { appendFileSync } from 'node:fs'
import { arbitraryOf, brokenVariants, edgesOf, plainest, Unsupported, type Arbitrary, type FastCheck, type JsonSchema, type RunDetails } from './arbitraries'
import type { Identity } from './context'
import { pauseErrorRecording } from './error-groups'
import { FellowError } from './errors'
import { muteLogger } from './logger'
import type { Middleware } from './middleware'
import { loadPath } from './project/files'
import { getApp, withApp } from './registry'
import type { RouteContract } from './route'
import type { CallOptions, CallResult } from './testing'
import { toJsonSchema, validate, type Schema, type ValidationIssue } from './validation'

export interface ContractsOptions {
  /** Limit the check to the routes of one module (route id prefix `<module>.`). Default: every route. */
  module?: string
  /**
   * Creates rows as the tenant of the check and returns values by name (`{ id: document.id }`). Most cases use them for the
   * path parameters, query and body fields with those names, so the handlers find what they look for; the others use a
   * value that does not exist. Runs for each route, which it receives (an approval needs a document that waits for one),
   * and again whenever a case changed the rows: do not repeat unique values in it.
   */
  seed?: (tenantId: string, route: string) => Promise<Record<string, unknown>>
  /**
   * Who calls, on top of an identity of the tenant that holds every permission. Give the `subject` of a user that exists
   * when the routes read or reference one. Runs as the tenant, after each `seed`, and receives the route too.
   */
  identity?: (tenantId: string, route: string) => Partial<Identity> | Promise<Partial<Identity>>
  /** Headers of every call, for routes that ask for one (`origin`). */
  headers?: Record<string, string>
  /** Bodies by route id, for the ones that cannot be drawn: a form with a file, a rule JSON Schema does not express. */
  bodies?: Record<string, unknown>
  /** Route ids to leave out: they call an AI provider or an outside service. The report lists them as not checked. */
  skip?: string[]
  /** Drawn cases of accepted input per route, on top of the limits of each field. Default: 25. */
  cases?: number
  /** Repeats one case: the text a failure prints. */
  replay?: string
  /** Return the report with its failures instead of failing. Default: false. */
  reportOnly?: boolean
}

export interface ContractFailure {
  route: string
  /** What does not hold: the answer to accepted input, to refused input, access, or repetition. */
  rule: 'accepted-input' | 'output' | 'refused-input' | 'access' | 'idempotency'
  message: string
  status: number
  code?: string
  /** The error behind a 5xx, which the answer never shows. */
  cause?: string
  input: { params?: unknown; query?: unknown; body?: unknown }
  /** Repeats only this case (`replay`). */
  replay?: string
}

export interface ContractsReport {
  tenant: string | null
  checked: {
    route: string
    /** Cases of accepted input, and how many of them ran the handler. */
    cases: number
    reached: number
    /** Share of the drawn inputs the contract accepts. Near zero, the cases explore a corner of what it allows. */
    drawnAccepted: number
    /** How many cases got each answer: `{ '200': 21, '404 records.document.not_found': 4 }`. */
    answers: Record<string, number>
    /** Answers to who may not call: without signing in, without the permission, without a tenant. */
    access: Partial<Record<'anonymous' | 'withoutPermission' | 'withoutTenant', number>>
    /** Inputs the contract refuses that were sent. */
    refused: number
  }[]
  /** Routes left out, or verified in part, and why. */
  notVerified: { route: string; reason: string }[]
  /** Domain errors a route answered with and does not declare in `errors`. */
  undeclared: { route: string; status: number; code: string }[]
  failures: ContractFailure[]
}

/** What the check needs from the test app. */
export interface ContractsHost {
  root: string
  routes: Map<string, { id: string } & object>
  call(routeId: string, options: CallOptions): Promise<CallResult>
  /** A tenant with every module active and all they ask for contracted. */
  tenant(): Promise<string | null>
  asTenant<T>(tenantId: string | null, run: () => Promise<T>): Promise<T>
  /** Turns a feature flag on for the tenant of the check. */
  enable(flag: string, tenantId: string | null): Promise<void>
  identity(overrides: Partial<Identity>): Identity
}

interface Input {
  params: Record<string, string>
  query: Record<string, string>
  body?: unknown
}

interface Outcome {
  status: number
  code?: string
  body: unknown
  /** How many times the handler ran. */
  reached: number
  cause?: unknown
  outside: string[]
}

/** Errors any route may answer with: Fellow raises them, so contracts do not repeat them. */
const OF_FELLOW = /^(?:auth|tenant|module|idempotency|request|validation|rate_limit|quota|config|ai|db|testing)\.|^route\.not_found$/
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS'])
const DRAWN = 200
const MAX_REFUSED = 60
/** How long, in ms, to go on with a route and to wait for one answer. */
export const patience = { route: 30_000, answer: 10_000 }

class Broken extends Error {
  /** The case that shows it, by the name that repeats it. */
  at = ''
  readonly failure: Omit<ContractFailure, 'route' | 'replay'>
  constructor(failure: Omit<ContractFailure, 'route' | 'replay'>) {
    super(failure.message)
    this.failure = failure
  }
}

/** The time of a route is over. */
class Late extends Error {}

/** Nothing more can be asked of the route: why. */
class Silent extends Error {}

/**
 * Stands for a value of `seed` in a drawn input, until the input is sent. Rows are created again when a case changes them,
 * and the same case still repeats and shrinks, because what was drawn does not have their ids.
 */
const mark = (name: string) => `\u0001seed:${name}\u0001`
const MARK = /^\u0001seed:(.+)\u0001$/s
const marked = (value: unknown): boolean => JSON.stringify(value)?.includes('\\u0001seed:') ?? false

/** `value` with the values of `seed` in the place of their marks. */
function filled(value: unknown, rows: Record<string, unknown>): unknown {
  if (typeof value === 'string') {
    const name = MARK.exec(value)?.[1]
    return name === undefined ? value : sent(rows[name])
  }
  if (!value || typeof value !== 'object' || value instanceof FormData) return value
  if (Array.isArray(value)) return value.map((item) => filled(item, rows))
  return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, filled(item, rows)]))
}

const nativeFetch = globalThis.fetch
const LOCAL = /^(localhost|127(?:\.\d+){3}|\[::1\]|0\.0\.0\.0)$/

/**
 * While contracts are checked, no `fetch` leaves this computer: drawn values must not reach somebody's service. It is the
 * way Fellow calls the outside (`safeFetch`, AI providers); a client over sockets or `node:http` is not covered.
 */
function keepInside(outside: Set<string>): () => void {
  // A test that replaced `fetch` has already decided what the outside answers.
  if (globalThis.fetch !== nativeFetch) return () => undefined
  const inside = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : String(input))
    if (LOCAL.test(url.hostname)) return nativeFetch(input as string, init)
    outside.add(url.host)
    throw new FellowError('testing.outside_call', `${url.host} was not called: app.checkContracts() lets no \`fetch\` leave this computer.`, { status: 503 })
  }
  globalThis.fetch = Object.assign(inside, { preconnect: nativeFetch.preconnect }) as typeof fetch
  return () => {
    globalThis.fetch = nativeFetch
  }
}

async function loadFastCheck(root: string): Promise<FastCheck> {
  const install = 'Run `bun add -d fast-check`.'
  let found: string
  try {
    found = Bun.resolveSync('fast-check', root)
  } catch {
    throw new FellowError('testing.fast_check_missing', `app.checkContracts() draws its cases with fast-check, which is not installed. ${install}`)
  }
  const fc = (await loadPath(found)) as unknown as FastCheck
  if (typeof fc.interruptAfterTimeLimit !== 'function') throw new FellowError('testing.fast_check_outdated', `app.checkContracts() needs fast-check 5 or newer. ${install}`)
  return fc
}

/** Whether the contract takes the value. One that throws has to be sent as accepted input: the route answers 500. */
function accepts(schema: Schema | undefined, value: unknown): boolean {
  if (!schema) return true
  try {
    return validate(schema, value).ok
  } catch {
    return true
  }
}

const accepted = (contract: RouteContract, input: Input): boolean =>
  Object.values(input.params).every((value) => value !== '') &&
  accepts(contract.input?.params, input.params) &&
  accepts(contract.input?.query, input.query) &&
  // The fields of a form only become an object in the route. Whoever wrote the form answers for it.
  (input.body instanceof FormData || accepts(contract.input?.body, input.body))

/** The value as it arrives: JSON has no `undefined`, dates or `-0`. */
const sent = (value: unknown): unknown => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)))
/** The value as it arrives in a URL. */
const inUrl = (value: unknown): Record<string, string> =>
  Object.fromEntries(Object.entries((value ?? {}) as Record<string, unknown>).filter(([, item]) => item !== undefined && item !== null).map(([name, item]) => [name, typeof item === 'object' ? JSON.stringify(item) : String(item)]))

const pathNames = (path: string) => [...path.matchAll(/:([^/]+)/g)].map((match) => match[1]!)

function inputOf(fc: FastCheck, contract: RouteContract, values: Record<string, unknown>, bodies: Record<string, unknown>, plain: boolean): Arbitrary<Input> {
  const part = (schema: Schema | undefined): Arbitrary<unknown> => (schema ? arbitraryOf(fc, toJsonSchema(schema, 'input'), { values, plain }) : fc.constant(undefined))
  const names = pathNames(contract.path)
  const params = contract.input?.params ? part(contract.input.params) : fc.constant(Object.fromEntries(names.map((name) => [name, values[name] ?? 'x'])))
  const body = Object.hasOwn(bodies, contract.id) ? fc.constant(bodies[contract.id]) : part(contract.input?.body)
  return fc.tuple<[unknown, unknown, unknown]>(params, part(contract.input?.query), body).map(([a, b, c]) => ({
    params: inUrl(a),
    query: inUrl(b),
    ...(contract.input?.body && { body: c instanceof FormData ? c : sent(c) }),
  }))
}

/** The changes that put one field at a time of `base` at each of its limits. */
function atTheLimits(contract: RouteContract, base: Input, values: Record<string, unknown>, others: Input[]): ((input: Input) => Input)[] {
  return (['params', 'query', 'body'] as const).flatMap((source) => {
    const schema = contract.input?.[source]
    if (!schema || base[source] instanceof FormData) return []
    const edges = edgesOf(toJsonSchema(schema, 'input'), base[source], values, others.map((other) => other[source]))
    return edges.map((edge) => (input: Input): Input => ({ ...input, [source]: source === 'body' ? sent(edge(input[source])) : inUrl(edge(input[source])) }))
  })
}

const size = (input: Input) => JSON.stringify(input).length

const unique = <T extends { input: Input }>(items: T[]): T[] => [...new Map(items.map((item) => [JSON.stringify(item.input), item])).values()]

/** An input to put limits in, and how it was made of a drawn one: others made the same way are likely to be taken too. */
interface Start {
  input: Input
  make: (drawn: Input) => Input
}

/** Why no drawn value is accepted: the first thing the contract says about one of them. */
function reasonOf(contract: RouteContract, input: Input): string {
  for (const source of ['params', 'query', 'body'] as const) {
    const schema = contract.input?.[source]
    if (!schema) continue
    const result = validate(schema, input[source])
    if (!result.ok) {
      const issue: ValidationIssue | undefined = result.issues[0]
      return `${[source, issue?.path].filter(Boolean).join('.')}: ${issue?.message ?? 'refused'}`
    }
  }
  return 'an empty path parameter'
}

const show = (input: Input): ContractFailure['input'] => ({
  ...(Object.keys(input.params).length > 0 && { params: input.params }),
  ...(Object.keys(input.query).length > 0 && { query: input.query }),
  ...(input.body !== undefined && { body: input.body instanceof FormData ? '(form)' : input.body }),
})

function explain(cause: unknown): string | undefined {
  if (cause === undefined) return undefined
  if (Array.isArray(cause)) return cause.map((issue: ValidationIssue) => `${issue.path || '(root)'}: ${issue.message}`).join('; ').slice(0, 600)
  if (cause instanceof Error) {
    const { detail } = cause as { detail?: unknown }
    return `${cause.message}${typeof detail === 'string' && detail ? ` (${detail})` : ''}`.slice(0, 600)
  }
  return String(cause).slice(0, 600)
}

/** Whether the database refused the row because of who called: the check made that user up. */
function refersToCaller(cause: unknown, caller: Identity): boolean {
  const { errno, detail } = (cause ?? {}) as { errno?: unknown; detail?: unknown }
  return errno === '23503' && typeof detail === 'string' && detail.includes(caller.subject)
}

/**
 * Whether the route said, on purpose, that something it depends on is not there: a service, an AI provider, its own
 * configuration. It is true of the computer the tests run on, and says nothing about the input.
 */
const unavailable = ({ status, code }: Outcome): boolean =>
  code === 'config.invalid' || (status >= 502 && status <= 504 && code !== undefined && code !== 'internal.error' && code !== 'db.timeout')

/** What is wrong with an answer to input the contract accepts. */
function judge(contract: RouteContract, outcome: Outcome): Pick<ContractFailure, 'rule' | 'message'> | undefined {
  const { status, code } = outcome
  if (status < 400 || (code && contract.errors?.includes(code)) || unavailable(outcome)) return undefined
  // What the outside would have answered is not known, so neither is what the route would have done with it.
  if (outcome.outside.length > 0) return undefined
  if (code === 'contract.output_invalid') return { rule: 'output', message: 'the answer does not match `output`' }
  if (status >= 500) return { rule: 'accepted-input', message: `answers ${status}${code ? ` ${code}` : ''} to input its contract accepts` }
  return undefined
}

export async function checkContracts(host: ContractsHost, options: ContractsOptions = {}): Promise<ContractsReport> {
  const fc = await loadFastCheck(host.root)
  const [replayRoute, replaySeed, replayCase] = options.replay ? options.replay.split(' ') : []
  const seed = replaySeed ? Number(replaySeed) : crypto.getRandomValues(new Int32Array(1))[0]!
  const cases = options.cases ?? 25
  const selected = [...host.routes.values()]
    .filter((contract): contract is RouteContract => (contract as { kind?: string }).kind !== 'page')
    .filter((contract) => (replayRoute ? contract.id === replayRoute : !options.module || contract.id.startsWith(`${options.module}.`)))
    .sort((a, b) => a.id.localeCompare(b.id))
  if (selected.length === 0) {
    throw new FellowError('testing.no_routes', replayRoute ? `There is no route "${replayRoute}" to repeat.` : `There is no route to check${options.module ? ` in module "${options.module}"` : ''}.`)
  }

  const tenant = await host.tenant()
  const report: ContractsReport = { tenant, checked: [], notVerified: [], undeclared: [], failures: [] }

  const outside = new Set<string>()
  const causes = new Map<string, unknown>()
  const restore = [keepInside(outside), muteLogger(), pauseErrorRecording()]
  // The check itself would run into the rate limits, and see nothing of the routes from there on.
  const unlimited = (list: readonly Middleware[] = []) => list.filter((entry) => entry.name !== 'rateLimit')
  const setup = {
    middleware: unlimited(getApp().middleware),
    onError: (error: unknown, details: { requestId: string }) => void causes.set(details.requestId, error),
  }
  try {
    await withApp(setup, async () => {
      for (const contract of selected) await checkRoute(contract)
      // What the last handler left running still has to find the outside closed.
      await Bun.sleep(100)
    })
  } finally {
    for (const undo of restore) undo()
  }

  const file = process.env.FELLOW_CONTRACTS_REPORT
  if (file) appendFileSync(file, `${JSON.stringify({ ...report, ...(options.reportOnly && { reportOnly: true }) })}\n`)
  // A report nobody reads is a test that always passes.
  if (report.failures.length > 0 && !options.reportOnly) throw new FellowError('testing.contract_broken', describeFailures(report), { details: report })
  return report

  async function checkRoute(contract: RouteContract): Promise<void> {
    const unverified = (reason: string) => report.notVerified.push({ route: contract.id, reason })
    if (options.skip?.includes(contract.id)) return void unverified('left out by the test (`skip`)')
    if (contract.signature === 'external') return void unverified('signed by an outside service: test it with a body that service sent')

    let rows: Record<string, unknown> = {}
    let caller = host.identity({ subject: crypto.randomUUID(), tenantId: tenant, permissions: ['*'] })
    let changed = false
    const createRows = async () => {
      const again = Object.keys(rows).length > 0
      try {
        if (options.seed) rows = await host.asTenant(tenant, () => options.seed!(tenant ?? '', contract.id))
        if (options.identity) caller = host.identity({ subject: caller.subject, tenantId: tenant, permissions: ['*'], ...(await host.asTenant(tenant, async () => options.identity!(tenant ?? '', contract.id))) })
      } catch (cause) {
        if (!again) throw cause
        throw new FellowError('testing.seed_repeats', `\`seed\` failed when it ran again for ${contract.id}, after a case changed the rows: ${explain(cause)}. Do not repeat unique values in it (\`crypto.randomUUID()\`).`, { cause })
      }
      changed = false
    }
    await createRows()
    const marks = Object.fromEntries(Object.keys(rows).map((name) => [name, mark(name)]))
    /** The input as it is sent, on rows no case has changed yet. */
    const ready = async (input: Input): Promise<Input> => {
      if (!marked(input)) return input
      if (changed) await createRows()
      return inFull(input)
    }
    const inFull = (input: Input): Input => ({ ...input, params: inUrl(filled(input.params, rows)), query: inUrl(filled(input.query, rows)), ...(input.body !== undefined && { body: filled(input.body, rows) }) })
    const allowed = (input: Input) => accepted(contract, inFull(input))
    /** `input` without what the contract can do without: what is changed in it is then all there is to look at. */
    const bare = (input: Input): Input =>
      (['query', 'body'] as const).reduce((least, source) => (least[source] === undefined ? least : { ...least, [source]: plainest(least[source], (value) => allowed({ ...least, [source]: value }), marked) }), input)
    if (contract.flag) await host.enable(contract.flag, tenant)

    const entry: ContractsReport['checked'][number] = { route: contract.id, cases: 0, reached: 0, drawnAccepted: 0, answers: {}, access: {}, refused: 0 }
    const fail = (failure: Omit<ContractFailure, 'route'>) => report.failures.push({ route: contract.id, ...failure })
    let ran = 0
    const watched: RouteContract = {
      ...contract,
      middleware: unlimited(contract.middleware),
      handler: (args) => {
        ran++
        return contract.handler(args)
      },
    }
    host.routes.set(contract.id, watched)

    const unsafe = !SAFE_METHODS.has(contract.method)
    const repeatable = !!contract.idempotent && unsafe
    const send = async (input: Input, identity: Identity | null, key: string = crypto.randomUUID()): Promise<Outcome> => {
      ran = 0
      outside.clear()
      const requestId = crypto.randomUUID()
      const late = Promise.withResolvers<null>()
      const timer = setTimeout(() => late.resolve(null), patience.answer)
      const result = await Promise.race([
        host.call(contract.id, {
          params: input.params,
          query: input.query,
          ...(input.body !== undefined && { body: input.body }),
          identity,
          headers: { ...options.headers, 'x-request-id': requestId, ...(repeatable && { 'idempotency-key': key }) },
        }),
        late.promise,
      ]).finally(() => clearTimeout(timer))
      if (!result) throw new Silent(`its answer did not end in ${patience.answer / 1000} s: a stream that stays open, or a handler that waits`)
      if (unsafe && ran > 0 && result.status < 400) changed = true
      const code = (result.body as { error?: { code?: unknown } } | null)?.error?.code
      const cause = causes.get(requestId)
      causes.delete(requestId)
      return { status: result.status, body: result.body, reached: ran, outside: [...outside], ...(typeof code === 'string' && { code }), ...(cause !== undefined && { cause }) }
    }
    const facts = (input: Input, outcome: Outcome) => ({
      status: outcome.status,
      ...(outcome.code && { code: outcome.code }),
      ...(outcome.cause !== undefined && { cause: explain(outcome.cause) }),
      input: show(input),
    })

    try {
      let drawn: Arbitrary<Input> | undefined
      let everyday: Input[] = []
      let starts: Start[] = []
      let sample: Input = { params: Object.fromEntries(pathNames(contract.path).map((name) => [name, marks[name] ?? 'x'])), query: {} }
      try {
        const raw = inputOf(fc, contract, marks, options.bodies ?? {}, false)
        const tries = await fc.sample(raw, { numRuns: DRAWN, seed })
        const good = tries.filter(allowed)
        entry.drawnAccepted = good.length / tries.length
        if (good.length === 0) {
          unverified(`none of ${DRAWN} drawn inputs is accepted (${reasonOf(contract, inFull(tries[0]!))}): give a value for that field in \`seed\`, or the whole body in \`bodies\``)
        } else {
          drawn = raw.filter(allowed)
          everyday = (await fc.sample(inputOf(fc, contract, marks, options.bodies ?? {}, true), { numRuns: DRAWN, seed })).filter(allowed)
          if (everyday.length === 0) everyday = good
          const least = everyday.reduce((least, input) => (size(input) < size(least) ? input : least))
          // The plainest first. A route may ask for more than its contract says, so the last ones keep their optional fields.
          const asDrawn = (input: Input) => input
          starts = unique([...[least, ...everyday.slice(0, 5)].map((input) => ({ input: bare(input), make: bare })), ...everyday.slice(5, 9).map((input) => ({ input, make: asDrawn }))])
          sample = starts[0]!.input
        }
      } catch (cause) {
        if (!(cause instanceof Unsupported)) throw cause
        unverified(`its input cannot be drawn (${cause.message}): give the body in \`bodies\``)
      }

      if (!replayCase) {
        await access(sample)
        if (drawn) await refusedInput(sample)
      }
      if (drawn) await acceptedInput(drawn, starts, everyday)
    } catch (cause) {
      if (!(cause instanceof Silent)) throw cause
      unverified(cause.message)
    } finally {
      host.routes.set(contract.id, contract)
    }
    report.checked.push(entry)

    function answers(): string {
      return Object.entries(entry.answers).map(([answer, count]) => `${count} × ${answer}`).join(', ') || 'none ran'
    }

    async function access(drawnInput: Input): Promise<void> {
      if (contract.access === 'public') return
      const input = await ready(drawnInput)
      const callers: [keyof typeof entry.access, string, Identity | null][] = [['anonymous', 'without signing in', null]]
      if (typeof contract.access === 'object') callers.push(['withoutPermission', `without the permission ${contract.access.permission}`, host.identity({ subject: crypto.randomUUID(), tenantId: tenant, permissions: [], roles: [] })])
      if (contract.tenant === 'required') callers.push(['withoutTenant', 'without a tenant', host.identity({ subject: crypto.randomUUID(), tenantId: null, permissions: ['*'] })])
      for (const [name, who, identity] of callers) {
        const outcome = await send(input, identity)
        entry.access[name] = outcome.status
        if (outcome.reached > 0 || outcome.status < 300 || outcome.status >= 500) fail({ rule: 'access', message: `answers ${outcome.status} ${who}`, ...facts(input, outcome) })
      }
    }

    async function refusedInput(drawnInput: Input): Promise<void> {
      const input = await ready(drawnInput)
      const broken: { what: string; input: Input }[] = []
      const body = contract.input?.body
      if (body && !(input.body instanceof FormData)) {
        if (!accepts(body, undefined)) broken.push({ what: 'no body', input: { ...input, body: undefined } })
        for (const variant of brokenVariants(toJsonSchema(body, 'input'), input.body)) {
          if (!accepts(body, variant.value)) broken.push({ what: `body: ${variant.what}`, input: { ...input, body: variant.value } })
        }
      }
      for (const source of ['query', 'params'] as const) {
        const schema = contract.input?.[source]
        if (!schema) continue
        const properties = Object.keys((toJsonSchema(schema, 'input') as JsonSchema).properties ?? {})
        for (const name of properties) {
          for (const value of ['not what was asked for', '-1.5', '\u0000']) {
            const changed = { ...input[source], [name]: value }
            if (!accepts(schema, changed)) broken.push({ what: `${source}: ${name} as ${JSON.stringify(value)}`, input: { ...input, [source]: changed } })
          }
        }
      }
      // The same few of every kind when there are too many: all of them say the same about the route.
      const step = Math.max(1, Math.ceil(broken.length / MAX_REFUSED))
      for (const { what, input: wrong } of broken.filter((_, index) => index % step === 0)) {
        const outcome = await send(wrong, contract.access === 'public' ? null : caller)
        entry.refused++
        if (outcome.reached > 0 || outcome.status < 400 || outcome.status >= 500) {
          fail({ rule: 'refused-input', message: `answers ${outcome.status}${outcome.code ? ` ${outcome.code}` : ''} to input its contract refuses (${what})`, ...facts(wrong, outcome) })
          return
        }
      }
    }

    /** One field of `start` at a time at each of its limits, and other inputs with the same limit. */
    function limitsOver({ input: start, make }: Start, everyday: Input[]): { input: Input; others: () => Input[] }[] {
      const limits = atTheLimits(contract, start, marks, everyday).map((limit, index) => ({
        input: limit(start),
        // Each limit has other inputs of its own, so a name that must be unique is a new one each time.
        others: () => {
          const others = [0, 1, 2, 3].map((turn) => limit(make(everyday[(4 * index + turn) % everyday.length]!))).filter(allowed)
          return unique([limit(start), ...others].map((input) => ({ input }))).slice(1).map(({ input }) => input)
        },
      }))
      return unique(limits.filter(({ input }) => allowed(input)))
    }

    async function acceptedInput(arbitrary: Arbitrary<Input>, starts: Start[], everyday: Input[]): Promise<void> {
      const elsewhere = new Set<string>()
      let failing = false
      let unknownCaller = false
      let missing: string | undefined
      const until = performance.now() + patience.route

      /** Sends one input and judges the answer. Says whether the route took the input. */
      const taken = async (drawnInput: Input): Promise<boolean> => {
        const input = await ready(drawnInput)
        const identity = contract.access === 'public' ? null : caller
        const key = crypto.randomUUID()
        const outcome = await send(input, identity, key)
        for (const name of outcome.outside) elsewhere.add(name)
        if (!failing) {
          entry.cases++
          if (outcome.reached > 0) entry.reached++
          const answer = [outcome.status, outcome.code].filter(Boolean).join(' ')
          entry.answers[answer] = (entry.answers[answer] ?? 0) + 1
          if (unavailable(outcome)) missing = explain(outcome.cause) ?? answer
        }
        const { code, status } = outcome
        if (code && (status < 500 || unavailable(outcome)) && !OF_FELLOW.test(code) && !contract.errors?.includes(code) && !report.undeclared.some((known) => known.route === contract.id && known.code === code)) {
          report.undeclared.push({ route: contract.id, status, code })
        }
        if (status >= 500 && refersToCaller(outcome.cause, caller)) {
          unknownCaller = true
          return true
        }
        const problem = judge(contract, outcome)
        if (problem) {
          failing = true
          throw new Broken({ ...problem, ...facts(input, outcome) })
        }
        if (status >= 400) return status >= 500
        if (!repeatable) return true
        const again = await send(input, identity, key)
        if (again.reached > 0 || again.status !== outcome.status || !Bun.deepEquals(again.body, outcome.body)) {
          failing = true
          throw new Broken({ rule: 'idempotency', message: again.reached > 0 ? 'ran again for a repeated Idempotency-Key' : 'answers a repeated Idempotency-Key differently', ...facts(input, again) })
        }
        return true
      }
      /** Runs a case that is not drawn. Its name repeats it. */
      const run = async (name: string, input: Input): Promise<boolean> => {
        if (performance.now() > until) throw new Late()
        try {
          return await taken(input)
        } catch (cause) {
          if (cause instanceof Broken) cause.at = name
          throw cause
        }
      }
      const limits = async () => {
        // A limit says something of the route when the rest of the input is one the route takes.
        let found: number | undefined
        for (const [index, { input }] of starts.entries()) {
          if (!(await run(`start:${index}`, input))) continue
          found = index
          break
        }
        for (const [index, { input, others }] of limitsOver(starts[found ?? 0]!, everyday).entries()) {
          if ((await run(`limit:${found ?? 0}.${index}.0`, input)) || found === undefined) continue
          // It takes other inputs and refused this one (a name already in use), so the limit was not tried yet.
          for (const [turn, other] of others().entries()) if (await run(`limit:${found}.${index}.${turn + 1}`, other)) break
        }
      }
      const draws = async (path?: string) => {
        let details: RunDetails<[Input]> | undefined
        await fc.assert(fc.property(arbitrary, async (input) => void (await taken(input))), {
          numRuns: cases,
          seed,
          ...(path && { path, endOnFailure: true }),
          noDefaultPlugins: true,
          plugins: [fc.interruptAfterTimeLimit(Math.max(1, until - performance.now())), () => ({ onAllRunsComplete: (result: RunDetails<[Input]>) => void (details = result) })],
        })
        if (details?.errorInstance instanceof Broken) details.errorInstance.at = `draw:${details.counterexamplePath}`
        if (details?.failed) throw details.errorInstance
        if (details?.interrupted) throw new Late()
      }
      const repeat = async (name: string) => {
        const [kind, place] = [name.slice(0, name.indexOf(':')), name.slice(name.indexOf(':') + 1)]
        if (kind === 'draw') return await draws(place)
        const [start = -1, limit = -1, turn = -1] = place.split('.').map(Number)
        const chosen = kind === 'limit' && starts[start] ? limitsOver(starts[start], everyday)[limit] : undefined
        const input = kind === 'limit' ? chosen && [chosen.input, ...chosen.others()][turn] : starts[start]?.input
        if (!input) throw new FellowError('testing.case_gone', `${contract.id} has no case "${name}" any more: its contract changed. Run the check without \`replay\`.`)
        await run(name, input)
      }
      try {
        if (Object.values(contract.input ?? {}).every((schema) => !schema) && pathNames(contract.path).length === 0) {
          // Without input there is nothing to vary: the second time only says whether the first one changed the answer.
          for (let time = 0; time < Math.min(2, cases); time++) await run('start:0', starts[0]!.input)
        } else if (replayCase) {
          await repeat(replayCase)
        } else {
          await limits()
          if (cases > 0) await draws()
        }
      } catch (cause) {
        if (cause instanceof Broken) return void fail({ ...cause.failure, replay: `${contract.id} ${seed} ${cause.at}` })
        if (cause instanceof Late) return void unverified(`${patience.route / 1000} s were enough for ${entry.cases} cases only`)
        throw cause
      }
      if (unknownCaller) {
        unverified('it stores who called, and that user does not exist: return the `subject` of one in `identity`')
      } else if (elsewhere.size > 0) {
        unverified(`calls ${[...elsewhere].sort().join(', ')}, and the check lets no \`fetch\` leave this computer: replace \`fetch\` in the test to say what it answers`)
      } else if (missing) {
        unverified(`something it depends on is not there in the tests: ${missing}`)
      } else if (entry.reached === 0) {
        unverified(`no case reached the handler (${answers()})${contract.flag ? `: its flag ${contract.flag} is off` : ''}`)
      } else if (!Object.keys(entry.answers).some((answer) => Number.parseInt(answer, 10) < 400)) {
        unverified(`no case succeeded (${answers()}), so its answer was never compared with \`output\`: create what it needs in \`seed\`, which receives the route id`)
      }
    }
  }
}

function describeFailures(report: ContractsReport): string {
  const routes = new Set(report.failures.map((failure) => failure.route)).size
  const lines = report.failures.map((failure) =>
    [
      `- ${failure.route} ${failure.message}`,
      ...Object.entries(failure.input).map(([source, value]) => `    ${source}: ${JSON.stringify(value).slice(0, 500)}`),
      ...(failure.cause ? [`    cause: ${failure.cause}`] : []),
      ...(failure.replay ? [`    repeat this case: replay: '${failure.replay}'`] : []),
    ].join('\n'),
  )
  return `${routes} of ${report.checked.length} route(s) do not keep their contract:\n${lines.join('\n')}`
}
