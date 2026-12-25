import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseCron, type JobWork } from '@fellowframework/core'
import { GENERATOR_OPTIONS, requireModule } from './generators'
import { assertIdentifier, camel, words } from './names'
import { executePlan } from './plan'
import { UsageError, requireArg, type Command, type CommandContext } from './runtime'

/** `<module>.<part>[.<part>...]`, every part snake_case. Returns the module and the rest. */
function qualified(context: CommandContext, what: string): { module: string; rest: string[]; name: string } {
  const name = requireArg(context, 0, `module.${what}`)
  const [module, ...rest] = name.split('.')
  if (!module || rest.length === 0) throw new UsageError(`Expected <module>.<${what}>, got "${name}".`)
  for (const part of [module, ...rest]) assertIdentifier(part, 'Name')
  requireModule(context, module)
  return { module, rest, name }
}

/**
 * A schedule queues the same payload on every run, `{}` when it sets none. Refuses a job whose file is missing
 * (the generated import would not resolve) or whose payload schema rejects `{}` (every run would fail validation),
 * so the generated pair always loads and runs. `defineSchedule` repeats the check at load time for edited files.
 */
function formatImportError(cause: unknown): string {
  const describe = (entry: unknown): string => {
    if (!entry || typeof entry !== 'object') return String(entry)
    const err = entry as { message?: string; specifier?: string; position?: { file?: string; line?: number } }
    const loc = err.position?.file ? `${err.position.file}${err.position.line ? `:${err.position.line}` : ''}: ` : ''
    const msg = err.message?.trim() || (err.specifier ? `Cannot resolve "${err.specifier}"` : String(entry))
    return `${loc}${msg}`.replace(/\.+$/, '')
  }
  if (cause && typeof cause === 'object' && Array.isArray((cause as { errors?: unknown[] }).errors) && (cause as { errors: unknown[] }).errors.length > 0) {
    return (cause as { errors: unknown[] }).errors.map(describe).join('; ')
  }
  return describe(cause)
}

async function assertSchedulable(context: CommandContext, module: string, file: string, job: string): Promise<void> {
  const path = `modules/${module}/jobs/${file}.ts`
  const absolute = join(context.root, path)
  if (!existsSync(absolute)) {
    throw new UsageError(`--job ${job} names the file ${path}, which does not exist. Pass the job's file name after the module (a job in jobs/report-build.ts is --job ${module}.report-build), or create the job with fellow make:job.`)
  }
  let definition: { name?: unknown; payload?: { safeParse?: (value: unknown) => { success: boolean; error?: { issues: { path: PropertyKey[]; message: string }[] } } } }
  try {
    definition = (await import(pathToFileURL(absolute).href)).default
  } catch (cause) {
    throw new UsageError(`Could not load ${path} to check its payload: ${formatImportError(cause)}. Fix the import or syntax error (run \`fellow check\`) and try again.`)
  } finally {
    // Read the file again on the next call in this process, after it is edited.
    delete require.cache[absolute]
  }
  if (typeof definition?.payload?.safeParse !== 'function') throw new UsageError(`${path} must default-export defineJob({...}).`)
  const parsed = definition.payload.safeParse({})
  if (parsed.success) return
  const fields = (parsed.error?.issues ?? []).map((issue) => `${issue.path.map(String).join('.') || '(payload)'}: ${issue.message}`).join('; ')
  throw new UsageError(
    `Job "${String(definition.name)}" (${path}) needs a payload (${fields}), and a schedule queues the same payload on every run, {} by default, so each run would be rejected. ` +
      `Make the job's payload accept {} (a scheduled job usually finds its own rows, e.g. payload: z.object({})), then run this command again; ` +
      `or, for a fixed value, write the schedule by hand with payload: { ... } (see fellow docs operations).`,
  )
}

/** What `--work` writes in the job, and what its comment then says about running again. */
const WORK: Record<JobWork, string> = {
  delivery: '`delivery`: up to 8 attempts in about an hour, 60 seconds each. A handler may run more than once: keep it idempotent.',
  collection: '`collection`: up to 4 attempts, 5, 10 and 20 minutes apart, 15 minutes each. A handler may run more than once: keep it idempotent.',
  once: '`once`: a single attempt of up to 15 minutes. If it fails or its worker is lost, it waits for a person (`fellow queue:list --status dead`).',
}

export const opsGeneratorCommands: Command[] = [
  {
    name: 'make:job',
    summary: 'Create a background job (runs in a worker, in the tenant context of whoever dispatched it).',
    usage: 'fellow make:job <module>.<name> [--work delivery|collection|once] [--queue default]',
    options: [
      ...GENERATOR_OPTIONS,
      { name: 'work', type: 'string', description: 'What the job is for, which decides its attempts, waits and timeout: `delivery` (e-mail, webhook, message), `collection` (reads an outside source) or `once` (expensive, or that must not happen twice). Default: 5 attempts, a few seconds apart.' },
      { name: 'queue', type: 'string', description: 'Queue name. Default: default.' },
    ],
    mutates: true,
    async run(context) {
      const { module, rest, name } = qualified(context, 'name')
      const queue = String(context.flags.queue ?? 'default')
      const work = context.flags.work as JobWork | undefined
      if (work !== undefined && !Object.hasOwn(WORK, work)) throw new UsageError(`--work takes ${Object.keys(WORK).join(', ')}, and not "${work}".`)
      return executePlan(context, [
        {
          path: `modules/${module}/jobs/${rest.join('.')}.ts`,
          content: `import { defineJob, z } from '@fellowframework/core'

/**
 * ${words(rest.join('_'))}. Dispatch with \`await dispatch(${camel(rest.join('_'))}Job, { ... })\`: inside a transaction
 * the job is queued only if the transaction commits.
 * ${work ? WORK[work] : 'Handlers may run more than once: keep them idempotent.'}
 */
export const ${camel(rest.join('_'))}Job = defineJob({
  name: '${name}',
  queue: '${queue}',
  payload: z.object({
    id: z.uuid(),
  }),
  ${work ? `work: '${work}'` : 'maxAttempts: 5'},
  async handler(payload, context) {
    // context.tenantId is the tenant of the dispatcher; sql() is scoped to it.
    void payload
    void context
  },
})

export default ${camel(rest.join('_'))}Job
`,
        },
      ])
    },
  },
  {
    name: 'make:workflow',
    summary: 'Create a durable workflow: steps that survive restarts, sleeps, signals and compensations.',
    usage: 'fellow make:workflow <module>.<name>',
    options: GENERATOR_OPTIONS,
    mutates: true,
    async run(context) {
      const { module, rest, name } = qualified(context, 'name')
      return executePlan(context, [
        {
          path: `modules/${module}/workflows/${rest.join('.')}.ts`,
          content: `import { defineWorkflow, z } from '@fellowframework/core'

/**
 * ${words(rest.join('_'))}. Start with \`startWorkflow(${camel(rest.join('_'))}, input, { idempotencyKey })\`.
 * The run function is replayed after every suspension: side effects belong inside ctx.step(),
 * whose results are stored and returned on replay. Changing steps of running instances needs a new version.
 */
export const ${camel(rest.join('_'))} = defineWorkflow({
  name: '${name}',
  version: 1,
  input: z.object({ id: z.uuid() }),
  async run(ctx, input) {
    const first = await ctx.step('first', async () => ({ id: input.id }), {
      // Undo this step if the workflow fails or is cancelled later.
      compensate: async () => undefined,
    })
    const decision = await ctx.waitForSignal<{ approved: boolean }>('decision', { timeout: '7d' })
    if (!decision?.approved) throw new Error('Not approved')
    return first
  },
})

export default ${camel(rest.join('_'))}
`,
        },
      ])
    },
  },
  {
    name: 'make:schedule',
    summary: 'Create a cron schedule that queues a job (once per active tenant by default, or once in all with --tenants none; deduplicated across instances).',
    usage: "fellow make:schedule <module>.<name> --job <module>.<job> [--cron '0 3 * * *'] [--tenants each|none]",
    options: [
      ...GENERATOR_OPTIONS,
      { name: 'job', type: 'string', description: 'Job to queue: <module>.<job> (a file in modules/<module>/jobs).' },
      { name: 'cron', type: 'string', description: "Cron expression in UTC. Default: '0 3 * * *'." },
      { name: 'tenants', type: 'string', description: "each: one job per active tenant, in its context (default). none: one job without tenant, for maintenance across the whole application." },
    ],
    mutates: true,
    async run(context) {
      const { module, rest, name } = qualified(context, 'name')
      const job = context.flags.job ? String(context.flags.job) : ''
      const [jobModule, ...jobRest] = job.split('.')
      if (jobModule !== module || jobRest.length === 0) throw new UsageError(`--job must be a job of module "${module}", e.g. --job ${module}.report.build.`)
      const cron = String(context.flags.cron ?? '0 3 * * *')
      try {
        parseCron(cron)
      } catch (cause) {
        throw new UsageError((cause as Error).message)
      }
      const tenants = String(context.flags.tenants ?? 'each')
      if (tenants !== 'each' && tenants !== 'none') throw new UsageError(`--tenants must be each or none, got "${tenants}".`)
      await assertSchedulable(context, module, jobRest.join('.'), job)
      const scope =
        tenants === 'none'
          ? 'once, without a tenant (maintenance). Tenant tables show the job no rows (RLS): to work per tenant, loop over listTenants() with runAsTenant()'
          : 'for each active tenant where the module is active, in that tenant\'s context'
      return executePlan(context, [
        {
          path: `modules/${module}/schedules/${rest.join('-')}.ts`,
          content: `import { defineSchedule } from '@fellowframework/core'
import job from '../jobs/${jobRest.join('.')}'

/** ${words(rest.join('_'))}: '${cron}' (UTC), ${scope}. \`payload\` is checked against the job payload schema. */
export default defineSchedule({ name: '${module}.${rest.join('-')}', cron: '${cron}', job${tenants === 'none' ? ", tenants: 'none'" : ''} })
`,
        },
      ])
    },
  },
  {
    name: 'make:channel',
    summary: 'Create a real-time channel for Server-Sent Events (tenant-scoped, permission-checked).',
    usage: 'fellow make:channel <module>.<resource> [--permission <module>.<resource>.read]',
    options: [...GENERATOR_OPTIONS, { name: 'permission', type: 'string', description: 'Permission needed to subscribe.' }],
    mutates: true,
    async run(context) {
      const { module, rest, name } = qualified(context, 'resource')
      const permission = context.flags.permission ? String(context.flags.permission) : null
      return executePlan(context, [
        {
          path: `modules/${module}/channels/${rest.join('.')}.ts`,
          content: `import { defineChannel } from '@fellowframework/core'

/** Live ${words(rest.join('_'))} updates. Publish with \`broadcast('${name}', 'event', data)\`; listen with subscribeChannel('${name}', ...). */
export default defineChannel({ name: '${name}'${permission ? `, permission: '${permission}'` : ''} })
`,
        },
      ])
    },
  },
]
