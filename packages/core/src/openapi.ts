import { resolveAuth } from './auth'
import { hasPermission } from './context'
import { FellowError, errors, toErrorBody } from './errors'
import { clientIp, resolveSecurityHeaders } from './middleware'
import type { RouteAccess } from './pipeline'
import { getApp } from './registry'

/** `openapi` in `defineApp`: serve the build-time OpenAPI 3.2.1 contract at `/__fellow/openapi.json`. Off unless set. */
export interface OpenApiOptions {
  /** Enable `/__fellow/openapi.json`. Default: `true` when an object is provided. */
  enabled?: boolean
  /** Who may read `/__fellow/openapi.json`. Default: `'authenticated'`. Set `'public'` only when you intend to publish the API contract. */
  access?: RouteAccess
  /** Overrides `info.title` from `package.json`. */
  title?: string
  /** Overrides `info.version` from `package.json`. */
  version?: string
  /** Optional OpenAPI `servers` list (for example `[{ url: 'https://api.example.com' }]`). */
  servers?: { url: string; description?: string }[]
  /** Glob patterns of paths to include (for example `['/api/open/**']`). When set, only matching paths and their referenced schemas are served. */
  include?: string[]
  /** Glob patterns of paths to exclude (applied after `include`). */
  exclude?: string[]
}

export interface OpenApiFilter {
  include?: string[]
  exclude?: string[]
}

export type OpenApiDocument = Record<string, unknown>

const SCHEMA_REF_PREFIX = '#/components/schemas/'

function collectSchemaRefs(node: unknown, out: Set<string>): void {
  if (!node || typeof node !== 'object') return
  if (Array.isArray(node)) {
    for (const item of node) collectSchemaRefs(item, out)
    return
  }
  const record = node as Record<string, unknown>
  if (typeof record.$ref === 'string' && record.$ref.startsWith(SCHEMA_REF_PREFIX)) {
    out.add(record.$ref.slice(SCHEMA_REF_PREFIX.length))
  }
  for (const value of Object.values(record)) collectSchemaRefs(value, out)
}

/**
 * Returns a copy of an OpenAPI document keeping only paths matching `include` (and not `exclude`),
 * plus only the `components.schemas` entries referenced transitively by those paths.
 */
export function filterOpenApiDocument(source: OpenApiDocument, filter: OpenApiFilter): OpenApiDocument {
  const include = filter.include?.length ? filter.include.map((pattern) => new Bun.Glob(pattern)) : null
  const exclude = filter.exclude?.length ? filter.exclude.map((pattern) => new Bun.Glob(pattern)) : null
  if (!include && !exclude) return source

  const rawPaths = (source.paths as Record<string, unknown> | undefined) ?? {}
  const paths: Record<string, unknown> = {}
  for (const [path, value] of Object.entries(rawPaths)) {
    if (include && !include.some((glob) => glob.match(path))) continue
    if (exclude && exclude.some((glob) => glob.match(path))) continue
    paths[path] = value
  }

  const rawComponents = source.components as Record<string, unknown> | undefined
  const rawSchemas = rawComponents?.schemas as Record<string, unknown> | undefined
  if (!rawSchemas) return { ...source, paths }

  const used = new Set<string>()
  const pending: string[] = []
  const initial = new Set<string>()
  collectSchemaRefs(paths, initial)
  for (const name of initial) if (name in rawSchemas && !used.has(name)) used.add(name), pending.push(name)
  while (pending.length > 0) {
    const name = pending.pop()!
    const nested = new Set<string>()
    collectSchemaRefs(rawSchemas[name], nested)
    for (const ref of nested) if (ref in rawSchemas && !used.has(ref)) used.add(ref), pending.push(ref)
  }
  const schemas: Record<string, unknown> = {}
  for (const [name, schema] of Object.entries(rawSchemas)) if (used.has(name)) schemas[name] = schema
  return { ...source, paths, components: { ...rawComponents, schemas } }
}

export const OPENAPI_PATH = '/__fellow/openapi.json'

let document: OpenApiDocument | null = null

/** Called at boot with the OpenAPI 3.2.1 document generated at build time (`#fellow/openapi`). */
export function setOpenApiDocument(next: OpenApiDocument | null): void {
  document = next
}

/** Returns the currently loaded OpenAPI 3.2.1 document, or `null` if none was loaded. */
export function getOpenApiDocument(): OpenApiDocument | null {
  return document
}

function resolveOpenApiConfig(): {
  access: RouteAccess
  title?: string
  version?: string
  servers?: { url: string; description?: string }[]
  include?: string[]
  exclude?: string[]
} | null {
  const option = getApp().openapi
  if (!option) return null
  if (option === true) return { access: 'authenticated' }
  if (option.enabled === false) return null
  return {
    access: option.access ?? 'authenticated',
    ...(option.title !== undefined && { title: option.title }),
    ...(option.version !== undefined && { version: option.version }),
    ...(option.servers !== undefined && { servers: option.servers }),
    ...(option.include !== undefined && { include: option.include }),
    ...(option.exclude !== undefined && { exclude: option.exclude }),
  }
}

/** `GET /__fellow/openapi.json`: serves the build-time OpenAPI 3.2.1 document when `openapi` is enabled in `app.ts`. */
export async function openApiHandler(request: Request, options: { ip?: string } = {}): Promise<Response> {
  const requestId = crypto.randomUUID()
  const secHeaders = resolveSecurityHeaders(getApp().security)
  try {
    const config = resolveOpenApiConfig()
    if (!config) throw errors.notFound('openapi.disabled', 'OpenAPI endpoint is not enabled for this application.')
    if (config.access !== 'public') {
      const ip = clientIp(request, options.ip ?? (request as Request & { ip?: string }).ip)
      const { identity } = await resolveAuth(request, { ip })
      if (!identity) throw errors.unauthenticated()
      if (typeof config.access === 'object' && !hasPermission(identity, config.access.permission)) {
        throw errors.forbidden(config.access.permission)
      }
    }
    if (!document) {
      throw errors.notFound('openapi.unavailable', 'OpenAPI document has not been loaded for this application.')
    }
    const filtered = filterOpenApiDocument(document, { include: config.include, exclude: config.exclude })
    const baseInfo = (filtered.info as Record<string, unknown> | undefined) ?? {}
    const payload: OpenApiDocument = {
      ...filtered,
      ...((config.title !== undefined || config.version !== undefined) && {
        info: {
          ...baseInfo,
          ...(config.title !== undefined && { title: config.title }),
          ...(config.version !== undefined && { version: config.version }),
        },
      }),
      ...(config.servers !== undefined && { servers: config.servers }),
    }
    return Response.json(payload, {
      headers: {
        ...secHeaders,
        'x-request-id': requestId,
        'cache-control': config.access === 'public' ? 'public, max-age=300' : 'private, no-store',
        'x-robots-tag': 'noindex',
      },
    })
  } catch (cause) {
    const error = cause instanceof FellowError ? cause : new FellowError('internal.error', 'An unexpected error occurred.', { cause })
    return Response.json(
      toErrorBody(error.status >= 500 ? new FellowError(error.code, error.message, { status: error.status }) : error, requestId),
      { status: error.status, headers: { ...secHeaders, 'x-request-id': requestId, ...(error.headers ?? {}) } },
    )
  }
}
