import { existsSync, readFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import type { Schema } from '../validation'
import type { Diagnostic } from '../diagnostics'
import { toJsonSchema } from '../validation'
import { FELLOW_VERSION } from '../version'
import {
  ASSISTANT_FILES,
  STACK_ASSISTANTS,
  parseStackAnswers,
  planStack,
  resolveStackAnswers,
  type ResolvedStackAnswers,
  type StackAnswers,
  type StackAssistant,
  type StackBlueprint,
  type StackNotificationChannel,
  type StackOperation,
} from '../stack'
import { withoutComments, withoutTexts } from './code-shape'
import { isPage, lineOf, readPackageJson, sortModules, type Project } from './discovery'
import { jobNumbers } from '../queue'
import type { RouteContract } from '../route'
import { acceptsApiKeys, validateProject } from './validator'

export const STACK_BLUEPRINT_FILE = '.fellow/stack.json'

export interface DetectedProjectStack {
  /** Whether the stack blueprint came from `.fellow/stack.json` or was inferred from project files. */
  source: 'blueprint' | 'inferred'
  blueprintFile: string | null
  blueprint: StackBlueprint
  observed: ResolvedStackAnswers
  /** Concrete discrepancies between `.fellow/stack.json` and the files on disk. */
  drift: string[]
}

const readTextIfExists = (file: string) => (existsSync(file) ? readFileSync(file, 'utf8') : '')
const SAFE_PROJECT_NAME = /^[a-z][a-z0-9-]*$/

function sanitizeProjectName(raw: string | undefined, root: string): string {
  const candidate = (raw ?? basename(root)).toLowerCase().replace(/^@[^/]+\//, '').replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '')
  return SAFE_PROJECT_NAME.test(candidate) ? candidate : 'my-app'
}

/**
 * Inspects a project directory (and optional loaded `Project`) to detect its active stack,
 * reconciling `.fellow/stack.json` when present with the packages, config and modules on disk.
 */
export function detectStackFromRoot(root: string, project?: Project): DetectedProjectStack {
  let pkg: { name?: string; dependencies?: Record<string, string>; devDependencies?: Record<string, string> } = {}
  const pkgPath = join(root, 'package.json')
  if (existsSync(pkgPath)) {
    try {
      pkg = readPackageJson(root)
    } catch {}
  }
  const deps: Record<string, string> = { ...pkg.dependencies, ...pkg.devDependencies }
  const appTs = withoutComments(readTextIfExists(join(root, 'app.ts')))
  const envExample = readTextIfExists(join(root, '.env.example'))
    .split('\n')
    .filter((line) => !/^\s*#/.test(line))
    .join('\n')
  const hasAstroConfig = existsSync(join(root, 'astro.config.ts')) || existsSync(join(root, 'astro.config.mjs'))
  const hasIndexHtml = existsSync(join(root, 'index.html'))
  const hasDocker = existsSync(join(root, 'docker-compose.yml')) || existsSync(join(root, 'compose.yml'))

  const modules = project?.modules ?? []
  const allRoutes = modules.flatMap((m) => m.routes.map((r) => r.contract))
  const hasPages = modules.some((m) => m.components.length > 0 || m.routes.some((r) => isPage(r.contract)))
  const hasMigrations = modules.some((m) => m.migrations.length > 0)
  const hasTenantTables =
    modules.some((m) => m.migrations.some((mig) => mig.analysis.tenantTables.length > 0)) ||
    allRoutes.some((r) => r.tenant === 'required')
  const hasAccounts = modules.some((m) => m.id === 'accounts')
  const hasProtectedRoutes = allRoutes.some((r) => r.access !== 'public')
  const allCode = [appTs, ...modules.flatMap((m) => m.sources.map((s) => s.code))].join('\n')

  const frontend: StackAnswers['frontend'] =
    deps['@fellowframework/astro'] || deps.astro || hasAstroConfig
      ? 'astro'
      : deps['@fellowframework/react'] || deps['@inertiajs/react'] || deps.react || modules.some((m) => Object.values(m.componentFiles).some((f) => f.endsWith('.tsx')))
        ? 'react'
        : deps['@fellowframework/vue'] || hasIndexHtml || hasPages
          ? 'vue'
          : 'none'

  // What only exists on PostgreSQL says there is one, before the first migration too.
  const usesDatabase =
    modules.some((m) => m.jobs.length + m.workflows.length + m.schedules.length > 0) ||
    /\btenancy\s*:|\bmoduleActivation\s*:\s*true|\bdatabaseChannel\b|\bpostgresStore\b/.test(appTs) ||
    /\bFELLOW_CACHE\s*=\s*postgres\b/.test(envExample)
  const database: StackAnswers['database'] =
    hasMigrations || hasAccounts || hasTenantTables || usesDatabase || /\bDATABASE_URL\b/.test(envExample)
      ? 'postgres'
      : 'none'

  const tenancy: StackAnswers['tenancy'] =
    hasTenantTables || /\btenancy\s*:/.test(appTs) || /\bmoduleActivation\s*:\s*true/.test(appTs)
      ? 'multi'
      : 'none'

  const auth: StackAnswers['auth'] =
    /\bcreateOidcClient\b|\bOIDC_ISSUER\b/.test(`${allCode}\n${envExample}`)
      ? 'oidc'
      : hasAccounts || (database === 'postgres' && /\bloginPath\s*:/.test(appTs)) // the sessions of Fellow live in the database
        ? 'sessions'
        : hasProtectedRoutes || /\b(?:jwksBearer|userinfoBearer|apiKeyBearer)\b|\bbearer\s*:/.test(appTs)
          ? 'bearer'
          : 'none'

  const notifications = new Set<StackNotificationChannel>()
  for (const mod of modules) {
    for (const n of mod.notifications) {
      for (const ch of Object.keys(n.definition.channels)) {
        if (ch === 'database' || ch === 'smtp' || ch === 'webhook') notifications.add(ch)
      }
    }
  }
  if (/\bsmtpChannel\b|\bSMTP_URL\b/.test(`${appTs}\n${envExample}`)) notifications.add('smtp')
  if (/\bwebhookChannel\b|\bNOTIFICATION_WEBHOOK_URL\b/.test(`${appTs}\n${envExample}`)) notifications.add('webhook')
  if (/\bdatabaseChannel\b/.test(appTs)) notifications.add('database')

  const operations = new Set<StackOperation>()
  if (modules.some((m) => m.jobs.length > 0)) operations.add('jobs')
  if (modules.some((m) => m.workflows.length > 0)) operations.add('workflows')
  if (modules.some((m) => m.schedules.length > 0)) operations.add('schedules')
  if (modules.some((m) => m.channels.length > 0)) operations.add('realtime')

  const cache: StackAnswers['cache'] =
    /\bFELLOW_CACHE\s*=\s*redis\b|\bREDIS_URL\b|\bredisStore\b/.test(`${appTs}\n${envExample}`)
      ? 'redis'
      : /\bFELLOW_CACHE\s*=\s*postgres\b|\bpostgresStore\b/.test(`${appTs}\n${envExample}`)
        ? 'postgres'
        : frontend === 'astro' && database === 'none'
          ? 'none'
          : 'memory'

  const storage: StackAnswers['storage'] =
    /\bFELLOW_STORAGE\s*=\s*s3\b|\bS3_BUCKET\b|\bs3Disk\b/.test(`${allCode}\n${envExample}`)
      ? 's3'
      : /\bFELLOW_STORAGE_PATH\b|\blocalDisk\b/.test(`${allCode}\n${envExample}`)
        ? 'local'
        : 'none'

  const ask = Boolean(deps['@fellowframework/ask'])
  const knowledge: StackAnswers['knowledge'] =
    /\bknowledge\s*:[\s\S]*contracts/.test(appTs)
      ? 'docs+contracts'
      : /\bknowledge\s*:/.test(appTs)
        ? 'docs'
        : 'none'
  const telemetry: StackAnswers['telemetry'] =
    /\b@fellowframework\/core\/otel\b|\bOTEL_EXPORTER_OTLP_ENDPOINT\b/.test(`${allCode}\n${envExample}`)
      ? 'otel'
      : 'none'

  const kind: StackAnswers['kind'] =
    frontend === 'none' && !hasAccounts
      ? 'api'
      : tenancy === 'multi' || (hasAccounts && /\bmoduleActivation\s*:\s*true/.test(appTs))
        ? 'saas'
        : frontend === 'astro' && database === 'none'
          ? 'site'
          : frontend === 'none'
            ? 'api'
            : 'web-app'

  const assistants: StackAssistant[] = STACK_ASSISTANTS.filter((a) => existsSync(join(root, ASSISTANT_FILES[a])))

  const deploy: StackAnswers['deploy'] =
    kind === 'site' && database === 'none'
      ? existsSync(join(root, 'wrangler.jsonc')) || existsSync(join(root, 'wrangler.toml')) || frontend === 'astro'
        ? 'cloudflare-static'
        : 'static'
      : 'aot-binary'

  const scale: StackAnswers['scale'] = cache === 'redis' || cache === 'postgres' ? 'multi-instance' : 'single-instance'

  const observed = resolveStackAnswers({
    projectName: sanitizeProjectName(pkg.name, root),
    kind,
    frontend,
    database,
    tenancy,
    auth,
    cache,
    storage,
    notifications: [...notifications].sort(),
    operations: [...operations].sort(),
    knowledge,
    ask,
    telemetry,
    deploy,
    scale,
    docker: hasDocker,
    assistants,
  })

  const bpPath = join(root, STACK_BLUEPRINT_FILE)
  let configured: StackBlueprint | null = null
  if (existsSync(bpPath)) {
    try {
      const parsed = parseStackAnswers(JSON.parse(readFileSync(bpPath, 'utf8')))
      if (parsed.ok) {
        const planned = planStack({ answers: parsed.value, useDefaults: true })
        if (planned.blueprint) configured = planned.blueprint
      }
    } catch {}
  }

  const drift: string[] = []
  if (configured) {
    if (configured.answers.database === 'none' && hasMigrations) {
      drift.push('.fellow/stack.json declares database="none", but the project contains SQL migrations.')
    }
    if (configured.answers.ask && !deps['@fellowframework/ask']) {
      drift.push('.fellow/stack.json enables ask=true, but @fellowframework/ask is not in package.json.')
    }
    if (configured.answers.storage === 's3' && !/\bS3_BUCKET\b|\bFELLOW_STORAGE\s*=\s*s3\b/.test(envExample) && envExample.length > 0) {
      drift.push('.fellow/stack.json declares storage="s3", but .env.example does not list S3_BUCKET / FELLOW_STORAGE=s3.')
    }
    if (configured.answers.cache === 'redis' && !/\bREDIS_URL\b|\bFELLOW_CACHE\s*=\s*redis\b/.test(envExample) && envExample.length > 0) {
      drift.push('.fellow/stack.json declares cache="redis", but .env.example does not list REDIS_URL / FELLOW_CACHE=redis.')
    }
    if (configured.answers.cache === 'postgres' && !/\bFELLOW_CACHE\s*=\s*postgres\b/.test(envExample) && envExample.length > 0) {
      drift.push('.fellow/stack.json declares cache="postgres", but .env.example does not list FELLOW_CACHE=postgres.')
    }
  }

  const blueprint = configured ?? planStack({ answers: observed, useDefaults: true }).blueprint!
  return {
    source: configured ? 'blueprint' : 'inferred',
    blueprintFile: configured ? STACK_BLUEPRINT_FILE : null,
    blueprint,
    observed,
    drift,
  }
}

/** Detects the active stack of a loaded Fellow `Project`. */
export function detectProjectStack(project: Project): DetectedProjectStack {
  return detectStackFromRoot(project.root, project)
}

const schemaOf = (schema: Schema | undefined, io: 'input' | 'output') => (schema ? toJsonSchema(schema, io) : null)

/**
 * Project Intelligence: a machine-readable map of the application, generated
 * from the code itself. Deterministic: the same sources produce the same map.
 */
export function buildIntelligence(project: Project, diagnostics: Diagnostic[] = validateProject(project)) {
  return {
    fellow: FELLOW_VERSION,
    stack: detectProjectStack(project),
    moduleOrder: sortModules(project.modules).ordered.map((module) => module.id),
    modules: project.modules.map((module) => ({
      id: module.id,
      dir: module.dir,
      version: module.manifest?.version ?? null,
      name: module.manifest?.name ?? null,
      description: module.manifest?.description ?? null,
      fellow: module.manifest?.fellow ?? null,
      dependencies: module.manifest?.dependencies ?? {},
      permissions: module.manifest?.permissions ?? {},
      entitlements: module.manifest?.entitlements ?? [],
      publicApi: module.hasPublicApi ? `${module.dir}/public.ts` : null,
      routes: module.routes
        .filter(({ contract }) => !isPage(contract))
        .map(({ file, contract: c }) => {
          const contract = c as RouteContract
          return {
            id: contract.id,
            method: contract.method,
            path: contract.path,
            summary: contract.summary ?? null,
            file,
            line: lineOf(module.sources.find((source) => source.file === file)?.code ?? '', 'defineRoute('),
            access: contract.access,
            tenant: contract.tenant,
            status: contract.status ?? 200,
            errors: [contract.errors ?? []].flat(),
            middleware: (contract.middleware ?? []).map((m) => m.name),
            input: {
              params: schemaOf(contract.input?.params, 'input'),
              query: schemaOf(contract.input?.query, 'input'),
              body: schemaOf(contract.input?.body, 'input'),
            },
            output: schemaOf(contract.output, 'output'),
            tests: module.tests.filter((test) => test.code.includes(contract.id)).map((test) => test.file),
          }
        }),
      pages: module.routes.flatMap(({ file, contract }) =>
        isPage(contract)
          ? [
              {
                id: contract.id,
                path: contract.path,
                component: contract.component,
                componentFile: module.componentFiles[contract.component] ?? `${module.dir}/pages/${contract.component.slice(module.id.length + 1)}.vue`,
                summary: contract.summary ?? null,
                file,
                access: contract.access,
                tenant: contract.tenant,
                input: { params: schemaOf(contract.input?.params, 'input'), query: schemaOf(contract.input?.query, 'input') },
                props: schemaOf(contract.props, 'output'),
                tests: module.tests.filter((test) => test.code.includes(contract.id)).map((test) => test.file),
              },
            ]
          : [],
      ),
      roles: module.manifest?.roles ?? {},
      policies: module.policies.map(({ file, definition }) => ({ name: definition.name, abilities: Object.keys(definition.abilities), file })),
      notifications: module.notifications.map(({ file, definition }) => ({ name: definition.name, channels: Object.keys(definition.channels), file })),
      config: module.config ? { file: module.config.file, schema: schemaOf(module.config.definition.schema, 'input') } : null,
      components: module.components,
      listeners: module.listeners,
      factories: module.factories,
      entities: module.entities.map(({ file, definition }) => ({
        name: definition.name,
        table: definition.table,
        file,
        schema: schemaOf(definition.schema, 'output'),
        ...(definition.search?.length && { search: [...definition.search] }),
      })),
      events: module.events.map(({ file, definition }) => ({
        name: definition.name,
        version: definition.version,
        file,
        payload: schemaOf(definition.payload, 'output'),
      })),
      jobs: module.jobs.map(({ file, name, queue, definition }) => ({ name, queue, work: definition.work ?? null, ...jobNumbers(definition), file, payload: schemaOf(definition.payload, 'input') })),
      services: module.services,
      migrations: module.migrations.map((migration) => ({
        name: migration.name,
        file: migration.file,
        checksum: migration.checksum,
        creates: migration.analysis.creates,
        tenantTables: migration.analysis.tenantTables,
        destructive: migration.analysis.destructive.length > 0,
      })),
      tables: module.migrations.flatMap((migration) => migration.analysis.creates),
      tests: module.tests.map((test) => test.file),
    })),
    diagnostics,
  }
}

export type Intelligence = ReturnType<typeof buildIntelligence>

/** OpenAPI 3.2.1 document derived from the route contracts (https://spec.openapis.org/oas/v3.2.1.html). */
export function buildOpenApi(project: Project, info: { title: string; version: string }) {
  const paths: Record<string, Record<string, unknown>> = {}
  const tags: { name: string; summary?: string; description?: string; kind: 'nav' }[] = []
  const errorResponse = {
    description: 'Error',
    content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } },
  }
  const tooManyRequests = { ...errorResponse, description: 'Too many requests', headers: { 'Retry-After': { description: 'Seconds to wait.', schema: { type: 'integer' } } } }
  const everyRouteIsLimited = withoutTexts(readTextIfExists(join(project.root, 'app.ts'))).includes('rateLimit(')
  for (const module of project.modules) {
    let hasApiRoutes = false
    for (const { contract: c } of module.routes) {
      if (isPage(c)) continue
      hasApiRoutes = true
      const contract = c as RouteContract
      const path = contract.path.replace(/:([^/]+)/g, '{$1}')
      const parameters: unknown[] = []
      for (const [location, schema] of [
        ['path', contract.input?.params],
        ['query', contract.input?.query],
      ] as const) {
        if (!schema) continue
        const json = toJsonSchema(schema, 'input') as { properties?: Record<string, unknown>; required?: string[] }
        for (const [name, property] of Object.entries(json.properties ?? {})) {
          parameters.push({ name, in: location, required: location === 'path' || !!json.required?.includes(name), schema: property })
        }
      }
      const secured = contract.access !== 'public'
      const status = contract.status ?? 200
      const mediaType = contract.contentType ? contract.contentType.split(';')[0]!.trim() : 'application/json'
      const successResponse =
        status === 204
          ? { description: 'No Content' }
          : {
              description: 'Success',
              content: { [mediaType]: { schema: toJsonSchema(contract.output, 'output') } },
            }
      ;(paths[path] ??= {})[contract.method.toLowerCase()] = {
        operationId: contract.id,
        ...(contract.summary && { summary: contract.summary }),
        tags: [module.id],
        ...(parameters.length > 0 && { parameters }),
        ...(contract.input?.body && {
          requestBody: { required: true, content: { 'application/json': { schema: toJsonSchema(contract.input.body, 'input') } } },
        }),
        responses: {
          [String(status)]: successResponse,
          ...(secured && { '401': errorResponse, '403': errorResponse }),
          ...((contract.input?.body || contract.input?.params || contract.input?.query) && { '422': errorResponse }),
          ...((everyRouteIsLimited || contract.middleware?.some(({ name }) => name === 'rateLimit')) && { '429': tooManyRequests }),
        },
        ...(secured && { security: [{ bearer: [] }, { session: [] }], 'x-fellow-permission': contract.access === 'authenticated' ? null : (contract.access as { permission: string }).permission }),
        'x-fellow-tenant': contract.tenant,
        'x-fellow-errors': contract.errors ?? [],
      }
    }
    if (hasApiRoutes) {
      tags.push({
        name: module.id,
        ...(module.manifest?.name && { summary: module.manifest.name }),
        ...(module.manifest?.description && { description: module.manifest.description }),
        kind: 'nav',
      })
    }
  }
  return {
    openapi: '3.2.1',
    info,
    ...(tags.length > 0 && { tags }),
    paths,
    components: {
      securitySchemes: {
        bearer: { type: 'http', scheme: 'bearer', ...(acceptsApiKeys(project) ? { description: 'An API key (`flw_…`) or a signed access token.' } : { bearerFormat: 'JWT' }) },
        session: { type: 'apiKey', in: 'cookie', name: 'fellow_session', description: 'Session cookie. Mutations also require the X-CSRF-Token header.' },
      },
      schemas: {
        Error: {
          type: 'object',
          required: ['error'],
          properties: {
            error: {
              type: 'object',
              required: ['code', 'message'],
              properties: { code: { type: 'string' }, message: { type: 'string' }, details: {}, requestId: { type: 'string' } },
            },
          },
        },
      },
    },
  }
}
