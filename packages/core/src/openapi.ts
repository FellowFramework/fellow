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
}

export type OpenApiDocument = Record<string, unknown>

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

function resolveOpenApiConfig(): { access: RouteAccess; title?: string; version?: string; servers?: { url: string; description?: string }[] } | null {
  const option = getApp().openapi
  if (!option) return null
  if (option === true) return { access: 'authenticated' }
  if (option.enabled === false) return null
  return {
    access: option.access ?? 'authenticated',
    ...(option.title !== undefined && { title: option.title }),
    ...(option.version !== undefined && { version: option.version }),
    ...(option.servers !== undefined && { servers: option.servers }),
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
    const baseInfo = (document.info as Record<string, unknown> | undefined) ?? {}
    const payload: OpenApiDocument = {
      ...document,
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
