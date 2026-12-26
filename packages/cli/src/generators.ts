import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { FELLOW_VERSION, type Diagnostic } from '@fellowframework/core'
import { isPage, loadProject } from '@fellowframework/core/project'
import { FIELD_TYPES, FIELD_TYPE_HELP, assertIdentifier, camel, parseFields, pascal, plural, resourceNames, words, type Field, type ResourceNames } from './names'
import { executePlan, type PlannedFile } from './plan'
import { UsageError, requireArg, type Command, type CommandContext } from './runtime'

/**
 * Range that new modules and applications declare. A pre-release (1.0.0-alpha.3) gives `^1.0.0-alpha.0`, which
 * accepts every later alpha, beta, rc and the final 1.x; `^1.0.0` would reject pre-releases.
 */
export const FELLOW_RANGE = (() => {
  const [core, pre] = FELLOW_VERSION.split('-', 2) as [string, string | undefined]
  const [major, minor] = core.split('.')
  return pre ? `^${core}-${pre.split('.')[0]}.0` : `^${major}.${minor}.0`
})()
export const GENERATOR_OPTIONS = [
  { name: 'dry-run', type: 'boolean' as const, description: 'Show the plan without writing files.' },
  { name: 'force', type: 'boolean' as const, description: 'Overwrite files that differ from the generated content.' },
]

export function requireModule(context: CommandContext, module: string): void {
  if (!existsSync(join(context.root, 'modules', module, 'module.ts'))) {
    throw new UsageError(`Module "${module}" does not exist. Run \`fellow make:module ${module}\` first.`)
  }
}

/** The module of a first resource, when there is none yet. A name that is almost the one of another module is a slip, and is refused. */
function missingModule(context: CommandContext, module: string, about: string): PlannedFile[] {
  const modules = join(context.root, 'modules')
  if (existsSync(join(modules, module, 'module.ts'))) return []
  const near = existsSync(modules) ? readdirSync(modules).find((id) => existsSync(join(modules, id, 'module.ts')) && edits(id, module) <= (module.length > 4 ? 2 : 1)) : undefined
  if (near) throw new UsageError(`Module "${module}" does not exist. Did you mean "${near}"? If not, run \`fellow make:module ${module}\` first.`)
  return moduleFiles(module, about)
}

/** How many letters have to change, enter or leave for one name to become the other. */
function edits(from: string, to: string): number {
  let row = Array.from({ length: to.length + 1 }, (_, column) => column)
  for (const [line, letter] of [...from].entries()) {
    const next = [line + 1]
    for (const [column, other] of [...to].entries()) next.push(Math.min(row[column]! + (letter === other ? 0 : 1), row[column + 1]! + 1, next[column]! + 1))
    row = next
  }
  return row[to.length]!
}

/**
 * Refuses a `--permission` the module does not declare: FW-ROUTE-008 requires a route's permission in its own
 * module's manifest. Reads the manifest the way `fellow check` does, by loading `module.ts`.
 */
export async function requireDeclaredPermission(context: CommandContext, module: string, permission: string): Promise<void> {
  const file = join(context.root, 'modules', module, 'module.ts')
  let declared: string[]
  try {
    declared = Object.keys(((await import(pathToFileURL(file).href)).default as { permissions?: Record<string, string> })?.permissions ?? {})
  } catch (cause) {
    throw new UsageError(`Could not load modules/${module}/module.ts to check --permission: ${(cause as Error).message}. Fix it (fellow check) and run the command again.`)
  } finally {
    delete require.cache[file]
  }
  if (declared.includes(permission)) return
  const sameModule = declared.length > 0 ? ` It declares: ${declared.join(', ')}.` : ' It declares none yet.'
  throw new UsageError(`--permission "${permission}" is not declared in modules/${module}/module.ts, and a route's permission must be declared by its own module.${sameModule} Leave --permission out to add one named after the route.`)
}

/** Adds permissions to a module manifest, preserving everything else. Returns null when nothing changes. */
export function addPermissions(context: CommandContext, module: string, permissions: Record<string, string>, notes: Diagnostic[], current = readFileSync(join(context.root, 'modules', module, 'module.ts'), 'utf8')): PlannedFile | null {
  const path = `modules/${module}/module.ts`
  const missing = Object.entries(permissions).filter(([key]) => !current.includes(`'${key}'`))
  if (missing.length === 0) return null
  const entries = missing.map(([key, description]) => `    '${key}': '${description}',`).join('\n')
  let content = current
  if (/permissions:\s*\{\s*\}/.test(current)) content = current.replace(/permissions:\s*\{\s*\}/, `permissions: {\n${entries}\n  }`)
  else if (/permissions:\s*\{[ \t]*\n/.test(current)) content = current.replace(/permissions:\s*\{[ \t]*\n/, (match) => `${match}${entries}\n`)
  if (content === current) {
    notes.push({
      id: 'FW-GEN-002',
      severity: 'warning',
      rule: 'manifest-permissions-updated',
      module,
      file: path,
      message: `Could not add permissions automatically: ${missing.map(([key]) => key).join(', ')}.`,
      suggestion: `Add them to \`permissions\` in ${path}.`,
    })
    return null
  }
  return { path, content, intent: 'update' }
}

/** Declares an event in `events.publishes` of the manifest. Returns null when nothing changes or it cannot be placed. */
export function addPublishedEvent(context: CommandContext, module: string, event: string, notes: Diagnostic[]): PlannedFile | null {
  const path = `modules/${module}/module.ts`
  const current = readFileSync(join(context.root, path), 'utf8')
  if (current.includes(`'${event}'`)) return null
  let content = current
  if (/publishes:\s*\[\s*\]/.test(current)) content = current.replace(/publishes:\s*\[\s*\]/, `publishes: ['${event}']`)
  else if (/publishes:\s*\[/.test(current)) content = current.replace(/publishes:\s*\[/, `publishes: ['${event}', `)
  else if (/\n  permissions:/.test(current)) content = current.replace(/\n  permissions:/, `\n  events: { publishes: ['${event}'], consumes: [] },\n  permissions:`)
  if (content === current) {
    notes.push({ id: 'FW-GEN-002', severity: 'warning', rule: 'manifest-events-updated', module, file: path, message: `Could not declare event ${event} automatically.`, suggestion: `Add it to \`events.publishes\` in ${path}.` })
    return null
  }
  return { path, content, intent: 'update' }
}

export function migrationPath(context: CommandContext, module: string, suffix: string): string {
  const dir = join(context.root, 'modules', module, 'migrations')
  const existing = existsSync(dir) ? readdirSync(dir).filter((file) => /^\d{4}_.*\.sql$/.test(file)).sort() : []
  const same = existing.find((file) => file.slice(5) === `${suffix}.sql`)
  if (same) return `modules/${module}/migrations/${same}`
  const next = existing.length === 0 ? 1 : Number(existing.at(-1)!.slice(0, 4)) + 1
  return `modules/${module}/migrations/${String(next).padStart(4, '0')}_${suffix}.sql`
}

// ── Templates ──────────────────────────────────────────────────────────────

export function moduleFiles(id: string, description?: string): PlannedFile[] {
  return [
    {
      path: `modules/${id}/module.ts`,
      content: `import { defineModule } from '@fellowframework/core'

export default defineModule({
  id: '${id}',
  version: '0.1.0',
  name: '${pascal(id)}',
${description ? `  description: '${description}',\n` : ''}  fellow: '${FELLOW_RANGE}',
  dependencies: {},
  permissions: {},
})
`,
    },
    {
      path: `modules/${id}/public.ts`,
      content: `// Public API of the "${id}" module.
// Other modules may import ONLY from this file, and must declare "${id}" in their manifest dependencies.
// Export services and types here deliberately; everything else in the module is internal.
export {}
`,
    },
  ]
}

function entityFiles(context: CommandContext, n: ResourceNames, fields: Field[]): PlannedFile[] {
  const zodLine = (field: Field, kind: 'zod' | 'input') =>
    `  ${field.name}: ${FIELD_TYPES[field.type][kind]}${field.nullable ? (kind === 'input' ? '.nullable().optional()' : '.nullable()') : ''},`
  const policy = `nullif(current_setting('app.tenant_id', true), '')::uuid`
  return [
    {
      path: `modules/${n.module}/entities/${n.entity}.ts`,
      content: `import { defineEntity, z } from '@fellowframework/core/contracts'

/** The id of a ${words(n.entity)} has a type of its own: the id of anything else does not compile in its place. */
export const ${n.entityVar}Id = z.uuid().brand<'${n.module}.${n.entity}'>()

/** Shape exposed by the module. \`tenant_id\` is deliberately absent: it never leaves the server. */
export const ${n.entityVar}Schema = z.object({
  id: ${n.entityVar}Id,
${fields.map((field) => zodLine(field, 'zod')).join('\n')}
  created_at: z.date(),
  updated_at: z.date(),
})

/** Fields accepted when creating a ${words(n.entity)}. */
export const ${n.entityVar}InputSchema = z.object({
${fields.map((field) => zodLine(field, 'input')).join('\n')}
})

export type ${n.Entity}Id = z.infer<typeof ${n.entityVar}Id>
export type ${n.Entity} = z.infer<typeof ${n.entityVar}Schema>
export type ${n.Entity}Input = z.infer<typeof ${n.entityVar}InputSchema>

export default defineEntity({ name: '${n.module}.${n.entity}', table: '${n.table}', schema: ${n.entityVar}Schema })
`,
    },
    {
      path: migrationPath(context, n.module, `create_${n.table}`),
      content: `-- Entity ${n.module}.${n.entity}. Owned by module "${n.module}".
create table ${n.table} (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null,
${fields.map((field) => `  ${field.name} ${FIELD_TYPES[field.type].sql}${field.nullable ? '' : ' not null'},`).join('\n')}
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index ${n.table}_tenant_created_idx on ${n.table} (tenant_id, created_at desc);

-- Tenant isolation enforced by the database, including for the table owner.
alter table ${n.table} enable row level security;
alter table ${n.table} force row level security;

create policy tenant_isolation on ${n.table}
  using (tenant_id = ${policy})
  with check (tenant_id = ${policy});
`.replace(/\n\n  created_at/, '\n  created_at'),
    },
  ]
}

export function needsModuleActivationInTest(root: string, moduleId: string): boolean {
  const appPath = join(root, 'app.ts')
  const modPath = join(root, 'modules', moduleId, 'module.ts')
  if (!existsSync(appPath) || !/\bmoduleActivation\s*:\s*true\b/.test(readFileSync(appPath, 'utf8'))) return false
  if (existsSync(modPath) && /\bcore\s*:\s*true\b/.test(readFileSync(modPath, 'utf8'))) return false
  return true
}

function resourceFiles(n: ResourceNames, fields: Field[], withPage = false, activateInTests = false): PlannedFile[] {
  const base = `modules/${n.module}`
  const route = `${n.module}.${n.entities}`
  const perm = `${n.module}.${n.entity}`
  const columns = ['tenant_id', ...fields.map((field) => field.name)].join(', ')
  const values = ['${useTenant()}', ...fields.map((field) => (field.nullable ? `\${input.${field.name} ?? null}` : `\${input.${field.name}}`))].join(', ')
  const required = fields.filter((field) => !field.nullable)
  const sample = `{ ${required.map((field) => `${field.name}: ${FIELD_TYPES[field.type].sample}`).join(', ')} }`
  const first = required[0]
  return [
    {
      path: `${base}/services/${n.entities}.ts`,
      content: `import { errors, sql, useTenant } from '@fellowframework/core'
import type { ${n.Entity}, ${n.Entity}Id, ${n.Entity}Input } from '../entities/${n.entity}'

// Every query is scoped twice: explicitly by tenant_id and by row-level security in the database.

export async function create${n.Entity}(input: ${n.Entity}Input): Promise<${n.Entity}> {
  const [row] = await sql<${n.Entity}>\`
    insert into ${n.table} (${columns})
    values (${values})
    returning *\`
  return row!
}

export async function list${n.Entities}(options: { limit: number; offset: number }): Promise<${n.Entity}[]> {
  return sql<${n.Entity}>\`
    select * from ${n.table}
    where tenant_id = \${useTenant()}
    order by created_at desc, id
    limit \${options.limit} offset \${options.offset}\`
}

export async function get${n.Entity}(id: ${n.Entity}Id): Promise<${n.Entity}> {
  const [row] = await sql<${n.Entity}>\`
    select * from ${n.table}
    where tenant_id = \${useTenant()} and id = \${id}\`
  if (!row) throw errors.notFound('${perm}.not_found', '${pascal(n.entity)} not found.')
  return row
}
`,
    },
    {
      path: `${base}/routes/${n.entities}.create.ts`,
      content: `import { defineRoute } from '@fellowframework/core'
import { ${n.entityVar}InputSchema, ${n.entityVar}Schema } from '../entities/${n.entity}'
import { create${n.Entity} } from '../services/${n.entities}'

export default defineRoute({
  id: '${route}.create',
  method: 'POST',
  path: '/api/${n.module}/${n.entities}',
  summary: 'Create a ${words(n.entity)}',
  input: { body: ${n.entityVar}InputSchema },
  output: ${n.entityVar}Schema,
  status: 201,
  access: { permission: '${perm}.create' },
  tenant: 'required',
  // Who created it, saved with it or not at all.
  audit: true,
  atomic: true,
  handler: ({ input }) => create${n.Entity}(input.body),
})
`,
    },
    {
      path: `${base}/routes/${n.entities}.list.ts`,
      content: `import { defineRoute, z } from '@fellowframework/core'
import { ${n.entityVar}Schema } from '../entities/${n.entity}'
import { list${n.Entities} } from '../services/${n.entities}'

export default defineRoute({
  id: '${route}.list',
  method: 'GET',
  path: '/api/${n.module}/${n.entities}',
  summary: 'List ${words(n.entities)}',
  input: {
    query: z.object({
      limit: z.coerce.number().int().min(1).max(100).default(20),
      offset: z.coerce.number().int().min(0).default(0),
    }),
  },
  output: z.object({ items: z.array(${n.entityVar}Schema) }),
  access: { permission: '${perm}.read' },
  tenant: 'required',
  handler: async ({ input }) => ({ items: await list${n.Entities}(input.query) }),
})
`,
    },
    {
      path: `${base}/routes/${n.entities}.get.ts`,
      content: `import { defineRoute, z } from '@fellowframework/core'
import { ${n.entityVar}Id, ${n.entityVar}Schema } from '../entities/${n.entity}'
import { get${n.Entity} } from '../services/${n.entities}'

export default defineRoute({
  id: '${route}.get',
  method: 'GET',
  path: '/api/${n.module}/${n.entities}/:id',
  summary: 'Get a ${words(n.entity)}',
  input: { params: z.object({ id: ${n.entityVar}Id }) },
  output: ${n.entityVar}Schema,
  access: { permission: '${perm}.read' },
  tenant: 'required',
  errors: ['${perm}.not_found'],
  handler: ({ input }) => get${n.Entity}(input.params.id),
})
`,
    },
    {
      path: `${base}/tests/${n.entities}.test.ts`,
      content: `import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { createTestApp, testIdentity, type TestApp } from '@fellowframework/core/testing'

const permissions = ['${perm}.create', '${perm}.read']
const sample = ${sample}

let app: TestApp
beforeAll(async () => {
  app = await createTestApp({ migrate: true })
})
afterAll(() => app.close())

async function caller(perms: string[] = permissions) {
  const identity = testIdentity({ permissions: perms })
${activateInTests ? `  await app.activate(identity.tenantId!, '${n.module}')\n` : ''}  return identity
}

describe('${route}', () => {
  test('${route}.create stores and returns the ${words(n.entity)}', async () => {
    const response = await app.call('${route}.create', { identity: await caller(), body: sample })
    expect(response.status).toBe(201)
    expect(response.body).toMatchObject(sample)
    expect(response.body.id).toBeString()
    expect(response.body.tenant_id).toBeUndefined()
  })
${
  first
    ? `
  test('${route}.create rejects invalid input', async () => {
    const response = await app.call('${route}.create', { identity: await caller(), body: {} })
    expect(response.status).toBe(422)
    expect(response.body.error.code).toBe('validation.failed')
  })
`
    : ''
}
  test('${route}.create requires authentication', async () => {
    const response = await app.call('${route}.create', { body: sample })
    expect(response.status).toBe(401)
  })

  test('${route}.create requires the permission', async () => {
    const response = await app.call('${route}.create', { identity: await caller(['${perm}.read']), body: sample })
    expect(response.status).toBe(403)
  })

  test('${route}.list returns only rows of the caller tenant', async () => {
    const alice = await caller()
    const bob = await caller()
    const created = await app.call('${route}.create', { identity: alice, body: sample })

    const own = await app.call('${route}.list', { identity: alice })
    expect(own.status).toBe(200)
    expect(own.body.items.map((item: { id: string }) => item.id)).toEqual([created.body.id])

    const other = await app.call('${route}.list', { identity: bob })
    expect(other.body.items).toEqual([])
  })

  test('${route}.get never crosses tenants', async () => {
    const alice = await caller()
    const bob = await caller()
    const created = await app.call('${route}.create', { identity: alice, body: sample })

    const own = await app.call('${route}.get', { identity: alice, params: { id: created.body.id } })
    expect(own.status).toBe(200)

    const other = await app.call('${route}.get', { identity: bob, params: { id: created.body.id } })
    expect(other.status).toBe(404)
    expect(other.body.error.code).toBe('${perm}.not_found')
  })
${
  withPage
    ? `
  test('${route}.index renders the page for readers only', async () => {
    const page = await app.call('${route}.index', { identity: await caller(), headers: { 'x-inertia': 'true' } })
    expect(page.status).toBe(200)
    expect(page.body.component).toBe('${n.module}/${n.entities}/Index')
    expect((await app.call('${route}.index', { identity: await caller([]), headers: { 'x-inertia': 'true' } })).status).toBe(403)
  })
`
    : ''
}})
`,
    },
  ]
}

// ── Commands ───────────────────────────────────────────────────────────────

const fieldsOption = { name: 'fields', type: 'string' as const, description: `Comma-separated fields: name:type[?] (? makes it nullable). Types: ${FIELD_TYPE_HELP}.` }
const tableOption = {
  name: 'table',
  type: 'string' as const,
  description: 'Table name instead of <module>_<English plural>, e.g. votacoes (the module prefix is added). Route paths and labels keep the English plural.',
}

function tableFlag(context: { flags: Record<string, unknown> }): string | undefined {
  const value = context.flags.table
  if (value === undefined) return undefined
  if (typeof value !== 'string' || !value) throw new UsageError('--table needs a name, e.g. --table votacoes.')
  return value
}

/**
 * The entities whose ids a path carries, by parameter: `:id` is the one of the route's resource (`document` or
 * `documents`), `:documentId` the one of `document`. An entity written before ids had a type of their own is left out.
 */
function pathIds(root: string, module: string, resource: string, params: string[]): Map<string, string> {
  const dir = join(root, 'modules', module, 'entities')
  const entities = (existsSync(dir) ? readdirSync(dir) : [])
    .filter((file) => file.endsWith('.ts'))
    .map((file) => file.replace(/\.ts$/, ''))
    .filter((entity) => new RegExp(`^export const ${camel(entity)}Id\\b`, 'm').test(readFileSync(join(dir, `${entity}.ts`), 'utf8')))
  return new Map(
    params.flatMap((name) => {
      const entity = entities.find((known) => (name === 'id' ? resource === known || resource === plural(known) : name === `${camel(known)}Id` || name === `${known}_id`))
      return entity ? [[name, entity] as const] : []
    }),
  )
}

/** Factories of a module, by file name. */
function factoriesOf(root: string, module: string): string[] {
  const dir = join(root, 'modules', module, 'factories')
  return existsSync(dir) ? readdirSync(dir).filter((file) => file.endsWith('.ts')).map((file) => file.replace(/\.ts$/, '')).sort() : []
}

/** The test that calls every route of a module with drawn values. `params` are the ids its routes ask for, and the factory makes the row of `:id`. */
function contractsSource(module: string, params: string[], migrate: boolean, factory?: string, people = false): string {
  const row = params.includes('id') ? factory : undefined
  const others = params.filter((name) => !row || name !== 'id')
  const seed = [
    ...(people
      ? [
          "      const [email, password] = [`${crypto.randomUUID()}@example.test`, crypto.randomUUID()]",
          "      const user = await createUser({ email, name: 'Ana', password })",
          '      await addMembership(user.id, tenantId || crypto.randomUUID(), [])',
        ]
      : []),
    ...(row ? [`      const ${camel(row)} = await ${camel(row)}Factory.create()`] : []),
    `      return { ${[...(people ? ['email', 'password'] : []), ...(row ? [`id: ${camel(row)}.id`] : []), ...others.map((name) => `${name}: crypto.randomUUID()`)].join(', ')} }`,
  ]
  return `import { afterAll, beforeAll, expect, test } from 'bun:test'
import { createTestApp, type TestApp } from '@fellowframework/core/testing'
${row ? `import ${camel(row)}Factory from '../factories/${row}'\n` : ''}${people ? "import { addMembership, createUser } from '../services/accounts'\n" : ''}
let app: TestApp
beforeAll(async () => {
  app = await createTestApp(${migrate ? '{ migrate: true }' : ''})
})
afterAll(() => app.close())

// Every route runs with values nobody chose. A failure prints the input and how to repeat it.
// Routes that call an AI provider or an outside service go to \`skip\`, and the report lists them as not verified.
test('the routes of ${module} keep their contracts', async () => {
  const report = await app.checkContracts({
    module: '${module}',${
      params.length > 0 || people
        ? `
    // ${people ? 'Somebody who exists, with this password: without it, no sign-in succeeds and its answer is not compared.' : `Rows that exist, by the name of the path parameter, query or body field that points to them. It runs for each
    // route and receives its id: \`async (tenantId, route) =>\` can leave the row in the state that route needs.`}
    seed: async (${people ? 'tenantId' : ''}) => {
${seed.join('\n')}
    },`
        : ''
    }
  })
  expect(report.checked.length).toBeGreaterThan(0)
}, 120_000)
`
}

/** The names of the path parameters in the source of routes. */
const paramsIn = (sources: string[]) => [...new Set(sources.flatMap((source) => [.../\bpath: '([^']*)'/.exec(source)?.[1]?.matchAll(/:([A-Za-z_]\w*)/g) ?? []].map((match) => match[1]!)))].sort()

/** The module of `make:auth`, whose sign-in needs a person: a password nobody has makes every case end in 401. */
const PEOPLE = 'modules/accounts/services/accounts.ts'
const hasPeople = (module: string, source: string) => module === 'accounts' && ['createUser', 'addMembership'].every((name) => source.includes(`export async function ${name}(`))

export const asksForContracts = (source: string) => source.includes('.checkContracts(')
/** The file of the contracts test of a module. The dot keeps it apart from the tests of a resource: `contract` has `contracts.test.ts`. */
const contractsPath = (module: string) => `modules/${module}/tests/routes.contracts.test.ts`

/**
 * The contracts test of each module that receives its first routes, in a project that has `fast-check` to draw the cases
 * (every new one has). The test calls every route of the module, so in one that already had routes only its author knows
 * which of them charge or send something: there, `notes` says the command.
 */
export function withContracts(root: string, planned: PlannedFile[], notes: Diagnostic[] = []): PlannedFile[] {
  const write = new Map(planned.map((file) => [file.path, file.content]))
  const read = (path: string) => write.get(path) ?? (existsSync(join(root, path)) ? readFileSync(join(root, path), 'utf8') : '')
  if (!/"fast-check":/.test(read('package.json'))) return planned
  const filesIn = (dir: string) => [...new Set([...(existsSync(join(root, dir)) ? readdirSync(join(root, dir)).map((file) => `${dir}/${file}`) : []), ...[...write.keys()].filter((path) => dirname(path) === dir)])].filter((path) => path.endsWith('.ts')).sort()
  const modules = [...new Set([...write.keys()].flatMap((path) => /^modules\/([^/]+)\/routes\/(?!.*\.page\.ts$)/.exec(path)?.[1] ?? []))]
  const migrate = [...write.keys()].some((path) => /^modules\/[^/]+\/migrations\//.test(path)) || (existsSync(join(root, 'modules')) && readdirSync(join(root, 'modules')).some((module) => existsSync(join(root, 'modules', module, 'migrations'))))
  return [
    ...planned,
    ...modules.flatMap((module): PlannedFile[] => {
      if (filesIn(`modules/${module}/tests`).some((path) => asksForContracts(read(path)))) return []
      const before = filesIn(`modules/${module}/routes`).filter((path) => !path.endsWith('.page.ts') && existsSync(join(root, path)))
      if (before.length > 0) {
        notes.push({
          id: 'FW-GEN-002',
          severity: 'warning',
          rule: 'contracts-of-the-first-routes',
          module,
          file: contractsPath(module),
          message: `Module "${module}" already had routes and has no test of its contracts, and this command did not write one: it would call all of them.`,
          suggestion: `Run \`fellow make:contracts ${module}\`, and leave out in \`skip\` the routes that charge, send or call another system.`,
        })
        return []
      }
      const factory = filesIn(`modules/${module}/factories`)[0]
      return [{
        path: contractsPath(module),
        content: contractsSource(module, paramsIn(filesIn(`modules/${module}/routes`).map(read)), migrate, factory && basename(factory, '.ts'), hasPeople(module, read(PEOPLE))),
      }]
    }),
  ]
}

export const generatorCommands: Command[] = [
  {
    name: 'make:module',
    summary: 'Create a business module (manifest and public API).',
    usage: 'fellow make:module <id> [--description "..."]',
    options: [{ name: 'description', type: 'string', description: 'What the module does (recorded in the manifest).' }, ...GENERATOR_OPTIONS],
    mutates: true,
    async run(context) {
      const id = assertIdentifier(requireArg(context, 0, 'id'), 'Module')
      const description = typeof context.flags.description === 'string' ? context.flags.description.replace(/'/g, '’') : undefined
      return executePlan(context, moduleFiles(id, description))
    },
  },
  {
    name: 'make:entity',
    summary: 'Create an entity: schema plus a tenant-isolated migration.',
    usage: 'fellow make:entity <module>.<entity> --fields title:string,notes:text? [--table <name>]',
    options: [fieldsOption, tableOption, ...GENERATOR_OPTIONS],
    mutates: true,
    async run(context) {
      const names = resourceNames(requireArg(context, 0, 'module.entity'), { table: tableFlag(context), root: context.root })
      requireModule(context, names.module)
      return executePlan(context, entityFiles(context, names, parseFields(context.flags.fields as string | undefined)))
    },
  },
  {
    name: 'make:resource',
    summary: 'Create a full vertical slice: entity, migration, service, create/list/get routes, permissions and tests. A module that does not exist yet is created too.',
    usage: 'fellow make:resource <module>.<entity> --fields title:string,notes:text? [--table <name>] [--page] [--locale en|pt-BR|es]',
    options: [
      fieldsOption,
      tableOption,
      { name: 'page', type: 'boolean', description: 'Also create an index page (list + create form).' },
      { name: 'locale', type: 'string', description: 'UI language for generated pages: en (default), pt-BR, or es.' },
      ...GENERATOR_OPTIONS,
    ],
    mutates: true,
    async run(context) {
      const names = resourceNames(requireArg(context, 0, 'module.entity'), { table: tableFlag(context), root: context.root })
      const fields = parseFields(context.flags.fields as string | undefined)
      const about = words(names.entities)
      const created = missingModule(context, names.module, `${about[0]!.toUpperCase()}${about.slice(1)}: ${fields.map((field) => words(field.name)).join(', ')}.`)
      const notes: Diagnostic[] = []
      const manifest = addPermissions(
        context,
        names.module,
        {
          [`${names.module}.${names.entity}.create`]: `Create ${words(names.entities)}`,
          [`${names.module}.${names.entity}.read`]: `Read ${words(names.entities)}`,
        },
        notes,
        created[0]?.content,
      )
      const { detectFrontend, detectLocale, factoryFile, resourcePageFiles } = await import('./generators-app')
      const locale = detectLocale(context.root, context.flags.locale as string | undefined)
      const pages = context.flags.page ? resourcePageFiles(names, fields, detectFrontend(context.root), locale) : []
      const activateInTests = needsModuleActivationInTest(context.root, names.module)
      return executePlan(
        context,
        withContracts(context.root, [...(manifest ? [manifest] : []), ...created.slice(1), ...entityFiles(context, names, fields), ...resourceFiles(names, fields, !!context.flags.page, activateInTests), factoryFile(names, fields), ...pages], notes),
        notes,
      )
    },
  },
  {
    name: 'make:route',
    summary: 'Create a route contract and its test: guarded by a permission (a new one named after the route, or an existing one with --permission), or public and rate limited by IP (--public).',
    usage: 'fellow make:route <module>.<resource>.<action> [--method POST] [--path /api/...] [--permission <module>.<...>] [--public [--limit 30]]',
    options: [
      { name: 'method', type: 'string', description: 'HTTP method. Default: GET.' },
      { name: 'path', type: 'string', description: 'Route path. Default: /api/<module>/<resource>/<action>.' },
      { name: 'permission', type: 'string', description: "A permission the module already declares in module.ts, instead of adding one named after the route (e.g. --permission records.document.manage). module.ts is left unchanged." },
      { name: 'public', type: 'boolean', description: "No login: access 'public', tenant 'none', rate limited by client IP. No permission is added." },
      { name: 'limit', type: 'string', description: 'With --public: requests per minute allowed from one IP. Default: 30.' },
      ...GENERATOR_OPTIONS,
    ],
    mutates: true,
    async run(context) {
      const id = requireArg(context, 0, 'module.resource.action')
      const [module, resource, action, ...rest] = id.split('.')
      if (!module || !resource || !action || rest.length > 0) throw new UsageError(`Expected <module>.<resource>.<action>, got "${id}".`)
      for (const part of [module, resource, action]) assertIdentifier(part, 'Name')
      requireModule(context, module)
      const method = String(context.flags.method ?? 'GET').toUpperCase()
      if (!['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) throw new UsageError(`Unsupported method "${method}".`)
      const path = String(context.flags.path ?? `/api/${module}/${resource}/${action}`)
      const params = [...path.matchAll(/:([A-Za-z_][\w]*)/g)].map((match) => match[1]!)
      const hasBody = ['POST', 'PUT', 'PATCH'].includes(method)
      const isPublic = !!context.flags.public
      if (!isPublic && context.flags.limit !== undefined) throw new UsageError('--limit applies to public routes only: add --public.')
      const existingPermission = context.flags.permission === undefined ? null : String(context.flags.permission)
      if (existingPermission !== null) {
        if (isPublic) throw new UsageError('--permission and --public exclude each other: a public route needs no permission.')
        await requireDeclaredPermission(context, module, existingPermission)
      }
      const permission = existingPermission ?? id
      const limit = Number(context.flags.limit ?? 30)
      if (!Number.isInteger(limit) || limit < 1 || limit > 10_000) throw new UsageError(`--limit must be a whole number of requests per minute from 1 to 10000, got "${context.flags.limit}".`)
      const ids = pathIds(context.root, module, resource, params)
      const schemaOf = (name: string) => (ids.has(name) ? `${camel(ids.get(name)!)}Id` : 'z.string().min(1)')
      const input = [
        params.length > 0 ? `params: z.object({ ${params.map((name) => (schemaOf(name) === name ? name : `${name}: ${schemaOf(name)}`)).join(', ')} })` : '',
        hasBody ? 'body: z.object({}).optional()' : '', // it has no field yet: a caller may send nothing
      ].filter(Boolean)
      const notes: Diagnostic[] = []
      const manifest = isPublic || existingPermission ? null : addPermissions(context, module, { [id]: `${pascal(action)} ${words(resource)}` }, notes)
      const sample = [params.length > 0 ? `params: { ${params.map((name) => `${name}: ${ids.has(name) ? 'crypto.randomUUID()' : "'sample'"}`).join(', ')} }` : ''].filter(Boolean)
      const imports = [...new Set(ids.values())].sort().map((entity) => `import { ${camel(entity)}Id } from '../entities/${entity}'\n`).join('')
      const call = [`identity: testIdentity({ permissions: ['${permission}'] })`, ...sample]
      const activateInTests = needsModuleActivationInTest(context.root, module)
      const route = isPublic
        ? `import { defineRoute, rateLimit, z } from '@fellowframework/core'
${imports}
/**
 * Public: anyone can call it, without login or tenant. Every request counts against the caller's IP: more than
 * ${limit} in a minute answers 429 \`rate_limit.exceeded\` with Retry-After. Behind a reverse proxy, set FELLOW_TRUST_PROXY
 * or every visitor shares the proxy's IP (fellow docs routes). Validate everything in \`input\` and return only what
 * a stranger may see.
 */
export default defineRoute({
  id: '${id}',
  method: '${method}',
  path: '${path}',
  summary: '${pascal(action)} ${words(resource)}',
${input.length > 0 ? `  input: { ${input.join(', ')} },\n` : ''}  output: z.object({ ok: z.boolean() }),
  access: 'public',
  tenant: 'none',
  middleware: [rateLimit({ limit: ${limit}, window: 60, by: 'ip' })],
  handler: async () => {
    // TODO: call a service from ../services and return a value matching \`output\`.
    return { ok: true }
  },
})
`
        : `import { defineRoute, z } from '@fellowframework/core'
${imports}
export default defineRoute({
  id: '${id}',
  method: '${method}',
  path: '${path}',
  summary: '${pascal(action)} ${words(resource)}',
${input.length > 0 ? `  input: { ${input.join(', ')} },\n` : ''}  output: z.object({ ok: z.boolean() }),
  access: { permission: '${permission}' },
  tenant: 'required',
  handler: async () => {
    // TODO: call a service from ../services and return a value matching \`output\`.
    return { ok: true }
  },
})
`
      const anonymous = `{ ${sample.join(', ')}${sample.length > 0 ? ', ' : ''}`
      const test = isPublic
        ? `import { afterAll, beforeAll, expect, setSystemTime, test } from 'bun:test'
import { createTestApp, type TestApp } from '@fellowframework/core/testing'

let app: TestApp
beforeAll(async () => {
  app = await createTestApp()
})
afterAll(() => app.close())

test('${id} answers anonymous callers', async () => {
  const response = await app.call('${id}', ${anonymous}ip: '203.0.113.10' })
  expect(response.status).toBe(200)
  expect(response.body).toEqual({ ok: true })
})

test('${id} allows ${limit} requests a minute per IP, then answers 429', async () => {
  setSystemTime(new Date('2030-01-01T00:00:01Z')) // one fixed-window minute for the whole test
  try {
    const ip = '203.0.113.20' // its own address: the counters are shared with the other tests
    for (let request = 0; request < ${limit}; request++) expect((await app.call('${id}', ${anonymous}ip })).status).toBe(200)
    const limited = await app.call('${id}', ${anonymous}ip })
    expect(limited.status).toBe(429)
    expect(limited.headers.get('retry-after')).toBeTruthy()
    expect((await app.call('${id}', ${anonymous}ip: '203.0.113.21' })).status).toBe(200) // another visitor is not affected
  } finally {
    setSystemTime()
  }
})
`
        : `import { afterAll, beforeAll, expect, test } from 'bun:test'
import { createTestApp, testIdentity, type TestApp } from '@fellowframework/core/testing'

let app: TestApp
beforeAll(async () => {
  app = await createTestApp(${activateInTests ? '{ migrate: true }' : ''})
})
afterAll(() => app.close())

test('${id} succeeds for an authorized identity', async () => {
${activateInTests ? `  const identity = testIdentity({ permissions: ['${permission}'] })\n  await app.activate(identity.tenantId!, '${module}')\n` : ''}  const response = await app.call('${id}', { ${(activateInTests ? ['identity', ...sample] : call).join(', ')} })
  expect(response.status).toBe(200)
  expect(response.body).toEqual({ ok: true })
})

test('${id} rejects anonymous and unauthorized callers', async () => {
  expect((await app.call('${id}', { ${call.slice(1).join(', ')} })).status).toBe(401)
  expect((await app.call('${id}', { ${['identity: testIdentity()', ...call.slice(1)].join(', ')} })).status).toBe(403)
})
`
      const files: PlannedFile[] = [
        { path: `modules/${module}/routes/${resource}.${action}.ts`, content: route },
        { path: `modules/${module}/tests/${resource}.${action}.test.ts`, content: test },
      ]
      return executePlan(context, withContracts(context.root, [...(manifest ? [manifest] : []), ...files], notes), notes)
    },
  },
  {
    name: 'make:migration',
    summary: 'Create a numbered SQL migration in a module (modules/<module>/migrations/NNNN_<name>.sql).',
    usage: 'fellow make:migration <module> <name> [--global]',
    options: [
      { name: 'global', type: 'boolean', description: 'Add a reminder comment for shared/global tables (-- fellow:global) instead of tenant RLS.' },
      ...GENERATOR_OPTIONS,
    ],
    mutates: true,
    async run(context) {
      const first = requireArg(context, 0, 'module')
      let module = first
      let rawName = context.args[1]
      if (!rawName && first.includes('.')) {
        const dot = first.indexOf('.')
        module = first.slice(0, dot)
        rawName = first.slice(dot + 1)
      }
      if (!rawName) throw new UsageError('Missing argument <name>. Usage: fellow make:migration <module> <name> [--global].')
      assertIdentifier(module, 'Module')
      requireModule(context, module)
      const normalized = rawName.trim().toLowerCase().replace(/-/g, '_')
      if (!/^[a-z][a-z0-9_]*$/.test(normalized)) {
        throw new UsageError(`Migration name must be snake_case (letters, digits, underscores), got "${rawName}".`)
      }
      const isGlobal = Boolean(context.flags.global)
      const path = migrationPath(context, module, normalized)
      const content = isGlobal
        ? `-- Migration: ${normalized} (${module})
-- Mark any shared table without tenant_id with: -- fellow:global ${module}_<table>
-- Note: migrations run without app.tenant_id; never rely on bare UPDATE/DELETE on RLS-enforced tables.

`
        : `-- Migration: ${normalized} (${module})
-- Tenant tables must declare tenant_id uuid not null, enable + force row level security, and create a tenant_isolation policy.
-- Note: migrations run without app.tenant_id; backfill rows on RLS tables via a job using listTenants() + runAsTenant().

`
      return executePlan(context, [{ path, content }])
    },
  },
  {
    name: 'make:event',
    summary: 'Create a typed, versioned event.',
    usage: 'fellow make:event <module>.<entity>.<fact>',
    options: GENERATOR_OPTIONS,
    mutates: true,
    async run(context) {
      const name = requireArg(context, 0, 'module.entity.fact')
      const [module, entity, fact, ...rest] = name.split('.')
      if (!module || !entity || !fact || rest.length > 0) throw new UsageError(`Expected <module>.<entity>.<fact>, got "${name}".`)
      for (const part of [module, entity, fact]) assertIdentifier(part, 'Name')
      requireModule(context, module)
      const notes: Diagnostic[] = []
      const manifest = addPublishedEvent(context, module, name, notes)
      return executePlan(context, [
        ...(manifest ? [manifest] : []),
        {
          path: `modules/${module}/events/${entity}.${fact}.ts`,
          content: `import { defineEvent, z } from '@fellowframework/core'

/** Emitted after a ${words(entity)} is ${words(fact)}. Bump \`version\` on any incompatible payload change. */
export const ${camel(`${entity}_${fact}`)} = defineEvent({
  name: '${name}',
  version: 1,
  payload: z.object({
    id: z.uuid(),
  }),
})

export default ${camel(`${entity}_${fact}`)}
`,
        },
      ], notes)
    },
  },
  {
    name: 'make:isolation',
    summary: 'Create a cross-tenant isolation test for a module: seeds data as tenant A (using a factory when present, or a custom seed for route-only modules) and calls every tenant-scoped route as tenant B.',
    usage: 'fellow make:isolation <module> [--factory <name>]',
    options: [...GENERATOR_OPTIONS, { name: 'factory', type: 'string', description: 'Factory file in modules/<module>/factories (default: the first one, when present).' }],
    mutates: true,
    async run(context) {
      const module = requireArg(context, 0, 'module')
      assertIdentifier(module, 'Module')
      requireModule(context, module)
      const factories = factoriesOf(context.root, module)
      const explicitFactory = context.flags.factory ? String(context.flags.factory) : undefined
      if (explicitFactory && !factories.includes(explicitFactory)) {
        throw new UsageError(
          factories.length
            ? `Unknown factory "${explicitFactory}". Factories: ${factories.join(', ')}.`
            : `Module "${module}" has no factories. Omit --factory to generate an isolation test with a custom seed, or create a factory first.`,
        )
      }
      const factory = explicitFactory ?? factories[0]
      if (factory) {
        return executePlan(context, [
          {
            path: `modules/${module}/tests/isolation.test.ts`,
            content: `import { afterAll, beforeAll, expect, test } from 'bun:test'
import { createTestApp, type TestApp } from '@fellowframework/core/testing'
import ${camel(factory)}Factory from '../factories/${factory}'

let app: TestApp
beforeAll(async () => {
  app = await createTestApp({ migrate: true })
})
afterAll(() => app.close())

// Tenant B (with every permission) must never read or change tenant A's data through any route.
// Add path parameters to the seed and bodies for mutating routes as the module grows.
test('no tenant-scoped route of ${module} reaches another tenant', async () => {
  const report = await app.checkIsolation({
    module: '${module}',
    seed: async () => {
      const row = await ${camel(factory)}Factory.create()
      return { id: row.id }
    },
  })
  expect(report.leaks).toEqual([])
  expect(report.checked.length).toBeGreaterThan(0)
})
`,
          },
        ])
      }

      // Route-only / integration module with no local factories: inspect its tenant-scoped routes and emit a clean,
      // FW-ARCH-001-compliant isolation test whose `seed(tenantId)` can seed via a public.ts service or app.call().
      const project = await loadProject(context.root)
      const mod = project.modules.find((entry) => entry.id === module)
      const tenantRoutes = (mod?.routes ?? [])
        .map((entry) => entry.contract)
        .filter((contract) => !isPage(contract) && contract.tenant === 'required')
        .sort((a, b) => a.id.localeCompare(b.id))
      const paramNames = [...new Set(tenantRoutes.flatMap((contract) => [...contract.path.matchAll(/:([^/]+)/g)].map((m) => m[1]!)))]
      const mutatingRoutes = tenantRoutes.filter((contract) => !['GET', 'HEAD', 'DELETE'].includes(contract.method))
      const seedReturn = paramNames.length ? `{ ${paramNames.map((name) => `${name}: crypto.randomUUID()`).join(', ')} }` : '{}'
      const bodiesComment = mutatingRoutes.length
        ? `\n    // Add valid request bodies to also exercise mutating routes:\n    // bodies: {\n${mutatingRoutes.map((route) => `    //   '${route.id}': {},`).join('\n')}\n    // },`
        : ''
      return executePlan(context, [
        {
          path: `modules/${module}/tests/isolation.test.ts`,
          content: `import { afterAll, beforeAll, expect, test } from 'bun:test'
import { createTestApp, type TestApp } from '@fellowframework/core/testing'

let app: TestApp
beforeAll(async () => {
  app = await createTestApp({ migrate: true })
})
afterAll(() => app.close())

// Tenant B (with every permission) must never read or change tenant A's data through any route of "${module}".
// Seed a real tenant A record via another module's public.ts service or app.call(..., { identity: testIdentity({ tenantId, permissions: ['*'] }) }).
test('no tenant-scoped route of ${module} reaches another tenant', async () => {
  const report = await app.checkIsolation({
    module: '${module}',
    seed: async (_tenantId) => {
      return ${seedReturn}
    },${bodiesComment}
  })
  expect(report.leaks).toEqual([])
  expect(report.checked.length).toBeGreaterThan(0)
})
`,
        },
      ])
    },
  },
  {
    name: 'make:contracts',
    summary: 'Create a contract test for a module: runs every route with drawn values and compares the answers with the contract. Accepted input never answers 5xx, the output matches, refused input answers 422, and who may not call gets 401 or 403.',
    usage: 'fellow make:contracts <module>',
    options: [...GENERATOR_OPTIONS],
    mutates: true,
    async run(context) {
      const module = requireArg(context, 0, 'module')
      assertIdentifier(module, 'Module')
      requireModule(context, module)
      const project = await loadProject(context.root)
      const routes = (project.modules.find((entry) => entry.id === module)?.routes ?? []).map((entry) => entry.contract).filter((contract) => !isPage(contract))
      if (routes.length === 0) throw new UsageError(`Module "${module}" has no routes to check. Create one with \`fellow make:route\` or \`fellow make:resource\`.`)
      const names = [...new Set(routes.flatMap((contract) => [...contract.path.matchAll(/:([^/]+)/g)].map((match) => match[1]!)))].sort()
      const migrate = project.modules.some((entry) => entry.migrations.length > 0)
      const installed = (() => {
        try {
          return !!Bun.resolveSync('fast-check', context.root)
        } catch {
          return false
        }
      })()
      const notes: Diagnostic[] = installed
        ? []
        : [{ id: 'FW-TEST-003', severity: 'warning', rule: 'fast-check-installed', message: 'app.checkContracts() draws its cases with fast-check, which is not installed.', suggestion: 'Run `bun add -d fast-check`.' }]
      const tests = `modules/${module}/tests`
      const existing = existsSync(join(context.root, tests)) ? readdirSync(join(context.root, tests)).sort().map((file) => `${tests}/${file}`).find((path) => path.endsWith('.ts') && asksForContracts(readFileSync(join(context.root, path), 'utf8'))) : undefined
      return executePlan(
        context,
        [
          {
            path: existing ?? contractsPath(module),
            content: contractsSource(module, names, migrate, factoriesOf(context.root, module)[0], hasPeople(module, existsSync(join(context.root, PEOPLE)) ? readFileSync(join(context.root, PEOPLE), 'utf8') : '')),
          },
        ],
        notes,
      )
    },
  },
]
