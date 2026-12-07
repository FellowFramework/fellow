/**
 * Normalized, traceable errors. Every error crossing an API boundary has a
 * stable machine-readable `code`, an HTTP status and optional structured details.
 */
export class FellowError extends Error {
  readonly code: string
  readonly status: number
  readonly details?: unknown
  /** Extra response headers (e.g. Retry-After). */
  readonly headers?: Record<string, string>

  constructor(
    code: string,
    message: string,
    options: { status?: number; details?: unknown; cause?: unknown; headers?: Record<string, string> } = {},
  ) {
    super(message, { cause: options.cause })
    this.name = 'FellowError'
    this.code = code
    this.status = options.status ?? 500
    this.details = options.details
    this.headers = options.headers
  }
}

export const errors = {
  unauthenticated: (message = 'Authentication is required.') =>
    new FellowError('auth.unauthenticated', message, { status: 401 }),
  /**
   * 403 Forbidden.
   * - `errors.forbidden()` or `errors.forbidden('mod.resource.action')` → `auth.forbidden` with optional `permission` detail.
   * - `errors.forbidden('mod.domain_code', 'Custom message.')` → custom 403 error code & message (matching `notFound` and `conflict`).
   */
  forbidden: (permissionOrCode?: string, message?: string) =>
    message !== undefined && permissionOrCode
      ? new FellowError(permissionOrCode, message, { status: 403 })
      : new FellowError('auth.forbidden', 'You are not allowed to perform this operation.', {
          status: 403,
          details: permissionOrCode ? { permission: permissionOrCode } : undefined,
        }),
  tenantRequired: () =>
    new FellowError('tenant.required', 'This operation requires a validated tenant context.', { status: 403 }),
  validation: (source: string, issues: unknown) =>
    new FellowError('validation.failed', `Invalid ${source}.`, { status: 422, details: { source, issues } }),
  notFound: (code: string, message = 'Resource not found.') => new FellowError(code, message, { status: 404 }),
  conflict: (code: string, message: string) => new FellowError(code, message, { status: 409 }),
  csrf: () => new FellowError('auth.csrf_mismatch', 'Missing or invalid CSRF token.', { status: 403 }),
}

export interface ErrorBody {
  error: { code: string; message: string; details?: unknown; requestId?: string }
}

export function toErrorBody(error: FellowError, requestId?: string): ErrorBody {
  return { error: { code: error.code, message: error.message, details: error.details, requestId } }
}
