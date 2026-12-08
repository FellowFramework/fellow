import { parseCron } from '@fellowframework/core'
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

export const opsGeneratorCommands: Command[] = [
  {
    name: 'make:job',
    summary: 'Create a background job (runs in a worker, in the tenant context of whoever dispatched it).',
    usage: 'fellow make:job <module>.<name> [--queue default]',
    options: [...GENERATOR_OPTIONS, { name: 'queue', type: 'string', description: 'Queue name. Default: default.' }],
    mutates: true,
    async run(context) {
      const { module, rest, name } = qualified(context, 'name')
      const queue = String(context.flags.queue ?? 'default')
      return executePlan(context, [
        {
          path: `modules/${module}/jobs/${rest.join('.')}.ts`,
          content: `import { defineJob, z } from '@fellowframework/core'

/**
 * ${words(rest.join('_'))}. Dispatch with \`await dispatch(${camel(rest.join('_'))}Job, { ... })\`: inside a transaction
 * the job is queued only if the transaction commits. Handlers may run more than once: keep them idempotent.
 */
export const ${camel(rest.join('_'))}Job = defineJob({
  name: '${name}',
  queue: '${queue}',
  payload: z.object({
    id: z.uuid(),
  }),
  maxAttempts: 5,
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
