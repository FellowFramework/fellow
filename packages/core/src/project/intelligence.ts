import type { Schema } from '../validation'
import type { Diagnostic } from '../diagnostics'
import { toJsonSchema } from '../validation'
import { FELLOW_VERSION } from '../version'
import { isPage, lineOf, sortModules, type Project } from './discovery'
import type { RouteContract } from '../route'
import { validateProject } from './validator'

const schemaOf = (schema: Schema | undefined, io: 'input' | 'output') => (schema ? toJsonSchema(schema, io) : null)

/**
 * Project Intelligence: a machine-readable map of the application, generated
 * from the code itself. Deterministic: the same sources produce the same map.
 */
export function buildIntelligence(project: Project, diagnostics: Diagnostic[] = validateProject(project)) {
  return {
    fellow: FELLOW_VERSION,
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
            errors: contract.errors ?? [],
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
                componentFile: `${module.dir}/pages/${contract.component.slice(module.id.length + 1)}.vue`,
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
      })),
      events: module.events.map(({ file, definition }) => ({
        name: definition.name,
        version: definition.version,
        file,
        payload: schemaOf(definition.payload, 'output'),
      })),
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

/** OpenAPI 3.1 document derived from the route contracts. */
export function buildOpenApi(project: Project, info: { title: string; version: string }) {
  const paths: Record<string, Record<string, unknown>> = {}
  const errorResponse = {
    description: 'Error',
    content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } },
  }
  for (const module of project.modules) {
    for (const { contract: c } of module.routes) {
      if (isPage(c)) continue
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
      ;(paths[path] ??= {})[contract.method.toLowerCase()] = {
        operationId: contract.id,
        summary: contract.summary,
        tags: [module.id],
        parameters,
        ...(contract.input?.body && {
          requestBody: { required: true, content: { 'application/json': { schema: toJsonSchema(contract.input.body, 'input') } } },
        }),
        responses: {
          [String(contract.status ?? 200)]: {
            description: 'Success',
            content: { 'application/json': { schema: toJsonSchema(contract.output, 'output') } },
          },
          ...(secured && { '401': errorResponse, '403': errorResponse }),
          ...((contract.input?.body || contract.input?.params || contract.input?.query) && { '422': errorResponse }),
        },
        ...(secured && { security: [{ bearer: [] }, { session: [] }], 'x-fellow-permission': contract.access === 'authenticated' ? null : (contract.access as { permission: string }).permission }),
        'x-fellow-tenant': contract.tenant,
        'x-fellow-errors': contract.errors ?? [],
      }
    }
  }
  return {
    openapi: '3.1.0',
    info,
    paths,
    components: {
      securitySchemes: {
        bearer: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' },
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
