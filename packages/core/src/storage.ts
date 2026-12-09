import { mkdir, readdir, rm, stat } from 'node:fs/promises'
import { dirname, join, resolve, sep } from 'node:path'
import { getEnv, requireEnv } from './config'
import { getContext } from './context'
import { FellowError, errors, toErrorBody } from './errors'
import { log } from './logger'
import { SECURITY_HEADERS } from './middleware'
import { timingSafeEqual } from './session'

export type StorageData = Blob | ArrayBuffer | Uint8Array | string

export interface StorageDisk {
  put(path: string, data: StorageData, options?: { contentType?: string }): Promise<void>
  /** Returns the file, or null when it does not exist. */
  get(path: string): Promise<Blob | null>
  exists(path: string): Promise<boolean>
  delete(path: string): Promise<void>
  /** Lists file paths under a prefix. */
  list(prefix: string): Promise<string[]>
  /**
   * Its own temporary URL for direct download (S3 presigns one). Disks without it, such as the local disk, get a
   * URL signed by Fellow and served at `/__fellow/files/...` (`signedFileUrl`).
   */
  temporaryUrl?(path: string, expiresInSeconds: number, options?: TemporaryUrlOptions): string
}

export interface TemporaryUrlOptions {
  /**
   * Download the file under this name (`content-disposition: attachment`). Without it, the browser shows images,
   * PDF, plain text, audio and video, and downloads every other type under the file's own name.
   */
  download?: string
  /**
   * `false`: the browser keeps no copy (`Cache-Control: no-store`), so a file deleted or replaced stops showing at
   * the next request, at the cost of downloading it again each time. Default `true`: cached privately until the URL
   * expires. Part of the signature, so it cannot be removed from a URL. A disk that cannot carry it in its own URL
   * (S3: a presigned URL takes the object's stored headers) gets a Fellow URL instead, served by the application.
   */
  cache?: boolean
}

/** Local filesystem disk. Paths can never escape `root`. */
export function localDisk(root = process.env.FELLOW_STORAGE_PATH ?? './storage'): StorageDisk {
  const base = resolve(root)
  const full = (path: string) => {
    const target = resolve(base, path)
    if (target !== base && !target.startsWith(base + sep)) throw new FellowError('storage.invalid_path', 'Invalid storage path.', { status: 400 })
    return target
  }
  return {
    async put(path, data) {
      const target = full(path)
      await mkdir(dirname(target), { recursive: true })
      await Bun.write(target, data)
    },
    async get(path) {
      const file = Bun.file(full(path))
      return (await file.exists()) ? file : null
    },
    exists: (path) => Bun.file(full(path)).exists(),
    async delete(path) {
      await rm(full(path), { force: true })
    },
    async list(prefix) {
      const dir = full(prefix)
      const out: string[] = []
      const walk = async (current: string) => {
        for (const entry of await readdir(current, { withFileTypes: true }).catch(() => [])) {
          const path = join(current, entry.name)
          if (entry.isDirectory()) await walk(path)
          else out.push(path.slice(base.length + 1).split(sep).join('/'))
        }
      }
      if ((await stat(dir).catch(() => null))?.isDirectory()) await walk(dir)
      return out.sort()
    },
  }
}

/** S3 and S3-compatible disks on Bun's native client. Credentials come from S3_* / AWS_* variables by default. */
export function s3Disk(options: ConstructorParameters<typeof Bun.S3Client>[0] = {}): StorageDisk {
  const client = new Bun.S3Client(options)
  return {
    async put(path, data, opts) {
      await client.write(path, data, { type: opts?.contentType })
    },
    async get(path) {
      const file = client.file(path)
      if (!(await file.exists())) return null
      // Bun's S3 file reports application/octet-stream; take the type from the extension, as the local disk does.
      const type = file.type && file.type !== 'application/octet-stream' ? file.type : Bun.file(path).type
      return new Blob([await file.arrayBuffer()], { type })
    },
    exists: (path) => client.file(path).exists(),
    async delete(path) {
      await client.file(path).delete()
    },
    async list(prefix) {
      const result = await client.list({ prefix })
      return (result.contents ?? []).map((entry) => entry.key).sort()
    },
    temporaryUrl: (path, expiresIn, options) =>
      client.presign(path, { expiresIn, ...(options?.download && { contentDisposition: contentDisposition('attachment', options.download) }) }),
  }
}

export function memoryDisk(): StorageDisk {
  const files = new Map<string, Blob>()
  return {
    async put(path, data, opts) {
      files.set(path, data instanceof Blob ? data : new Blob([data as BlobPart], { type: opts?.contentType }))
    },
    get: async (path) => files.get(path) ?? null,
    exists: async (path) => files.has(path),
    async delete(path) {
      files.delete(path)
    },
    list: async (prefix) => [...files.keys()].filter((key) => key.startsWith(prefix)).sort(),
  }
}

let disk: StorageDisk | undefined

/** Selects the disk. Default: `FELLOW_STORAGE=s3` uses S3, anything else the local disk. */
export function configureStorage(next: StorageDisk): void {
  disk = next
}

export function getDisk(): StorageDisk {
  disk ??= process.env.FELLOW_STORAGE === 's3' ? s3Disk() : localDisk()
  return disk
}

function normalize(path: string): string {
  const clean = path.replace(/\\/g, '/').replace(/^\/+/, '')
  if (!clean || clean.split('/').some((part) => part === '..' || part === '.' || part === '')) {
    throw new FellowError('storage.invalid_path', 'Invalid storage path.', { status: 400 })
  }
  return clean
}

function scoped(prefix: () => string) {
  const p = (path: string) => `${prefix()}${normalize(path)}`
  return {
    put: async (path: string, data: StorageData, options?: { contentType?: string }) => getDisk().put(p(path), data, options),
    get: async (path: string) => getDisk().get(p(path)),
    exists: async (path: string) => getDisk().exists(p(path)),
    delete: async (path: string) => getDisk().delete(p(path)),
    async list(dir = '') {
      const base = prefix()
      return (await getDisk().list(dir ? `${base}${normalize(dir)}` : base)).map((key) => key.slice(base.length))
    },
    /**
     * A URL that downloads the file without authentication until it expires (default 300 s, at most 7 days).
     * S3 presigns it; every other disk, and S3 with `cache: false`, gets a Fellow URL, relative to the application
     * (`/__fellow/files/...`).
     */
    temporaryUrl(path: string, expiresInSeconds = 300, options?: TemporaryUrlOptions) {
      const current = getDisk()
      checkExpiry(expiresInSeconds)
      // A disk's own URL cannot promise `no-store` (an S3 presign has no response-cache-control): Fellow serves it.
      return current.temporaryUrl && options?.cache !== false ? current.temporaryUrl(p(path), expiresInSeconds, options) : signedFileUrl(p(path), expiresInSeconds, options)
    },
  }
}

/**
 * Tenant-scoped storage: every path lives under `tenants/<tenantId>/` and requires a tenant context.
 * `storage.global` is for files intentionally shared by all tenants.
 */
export const storage = Object.assign(
  scoped(() => {
    const tenantId = getContext()?.tenantId
    if (!tenantId) throw errors.tenantRequired()
    return `tenants/${tenantId}/`
  }),
  { global: scoped(() => 'global/') },
)

// ── Signed file URLs (`/__fellow/files/...`) ────────────────────────────────

/** Where Fellow serves files of disks that cannot presign a URL themselves. */
export const FILES_PATH = '/__fellow/files/'

/** S3 presigned URLs last at most 7 days; Fellow's follow the same limit. */
const MAX_EXPIRY_SECONDS = 7 * 24 * 3600

/** Prefix of every signed message: `FELLOW_SECRET` also signs access tokens, so a file signature can never pass for one. */
const SIGNING_CONTEXT = 'fellow:file-url:v1'

function checkExpiry(seconds: number): void {
  if (!Number.isInteger(seconds) || seconds < 1 || seconds > MAX_EXPIRY_SECONDS) {
    throw new FellowError('storage.invalid_expiry', `A temporary URL lasts between 1 and ${MAX_EXPIRY_SECONDS} seconds (7 days), got ${seconds}.`, { status: 500 })
  }
}

/**
 * The signed message is a JSON array, so no key or download name can shift where one field ends and the next begins.
 * `no-store` is appended only when the URL asks for it: URLs issued before the option existed keep their signature.
 */
function fileSignature(secret: string, key: string, expires: number, download: string, cache = true): string {
  return new Bun.CryptoHasher('sha256', secret).update(JSON.stringify([SIGNING_CONTEXT, key, expires, download, ...(cache ? [] : ['no-store'])])).digest('base64url')
}

/**
 * Signs a URL for a key of the configured disk (the full key: `tenants/<id>/...` or `global/...`). The URL is the
 * permission: whoever has it downloads the file until it expires, without a session. Prefer
 * `storage.temporaryUrl`, which adds the tenant prefix and uses the disk's own URL when it has one.
 *
 * The expiry is rounded up to a tenth of the lifetime (at most an hour), so the same file asked for again within
 * that window gets the same URL and browsers reuse their cached copy. A URL therefore lives up to 10% longer.
 */
export function signedFileUrl(key: string, expiresInSeconds = 300, options: TemporaryUrlOptions = {}): string {
  checkExpiry(expiresInSeconds)
  const clean = normalize(key)
  const step = Math.min(3600, Math.max(1, Math.floor(expiresInSeconds / 10)))
  const expires = Math.ceil((Math.floor(Date.now() / 1000) + expiresInSeconds) / step) * step
  const download = options.download ?? ''
  const cache = options.cache !== false
  const query = new URLSearchParams({ expires: String(expires) })
  if (download) query.set('download', download)
  if (!cache) query.set('cache', 'no-store')
  query.set('signature', fileSignature(requireEnv('FELLOW_SECRET'), clean, expires, download, cache))
  return `${FILES_PATH}${clean.split('/').map(encodeURIComponent).join('/')}?${query}`
}

/** Types a browser shows without running anything; every other type is sent as a download. */
const INLINE_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'image/avif',
  'application/pdf',
  'text/plain',
  'audio/mpeg',
  'audio/ogg',
  'audio/wav',
  'audio/webm',
  'video/mp4',
  'video/webm',
  'video/ogg',
])

/** `content-disposition` with an ASCII fallback and the UTF-8 name (RFC 6266). */
function contentDisposition(kind: 'inline' | 'attachment', name: string): string {
  const fallback = name.replace(/[^\x20-\x7e]|["\\]/g, '_')
  return `${kind}; filename="${fallback}"; filename*=UTF-8''${encodeURIComponent(name)}`
}

function fileError(code: string, message: string, status: number): Response {
  return Response.json(toErrorBody(new FellowError(code, message, { status })), {
    status,
    headers: { ...SECURITY_HEADERS, 'cache-control': 'no-store' },
  })
}

/**
 * Serves `GET`/`HEAD /__fellow/files/<key>?expires=&signature=[&download=][&cache=no-store]`: checks the signature (also against
 * `FELLOW_SECRET_PREVIOUS` during a rotation) and the expiry, then streams the file from the configured disk.
 * Supports a single byte range (video, audio, large PDFs). Mounted by `fellowNitro()` and by test apps.
 */
export async function serveSignedFile(request: Request): Promise<Response> {
  if (request.method !== 'GET' && request.method !== 'HEAD') return fileError('http.method_not_allowed', 'Only GET and HEAD are allowed.', 405)
  const url = new URL(request.url)
  let key: string
  try {
    const segments = url.pathname.slice(FILES_PATH.length).split('/').map(decodeURIComponent)
    if (segments.some((segment) => segment.includes('/') || segment.includes('\\') || segment.includes('\0'))) throw new Error('separator')
    key = normalize(segments.join('/'))
  } catch {
    return fileError('storage.url_invalid', 'Invalid or tampered file URL.', 403)
  }
  const expires = Number(url.searchParams.get('expires'))
  const signature = url.searchParams.get('signature') ?? ''
  const download = url.searchParams.get('download') ?? ''
  const cacheParam = url.searchParams.get('cache')
  const cache = cacheParam !== 'no-store'
  const now = Math.floor(Date.now() / 1000)
  const env = getEnv()
  const secrets = [env.FELLOW_SECRET, env.FELLOW_SECRET_PREVIOUS].filter((secret): secret is string => !!secret)
  if (
    !Number.isInteger(expires) ||
    (cacheParam !== null && cache) ||
    !secrets.some((secret) => timingSafeEqual(signature, fileSignature(secret, key, expires, download, cache)))
  ) {
    return fileError('storage.url_invalid', 'Invalid or tampered file URL.', 403)
  }
  if (expires < now) return fileError('storage.url_expired', 'This file URL has expired. Ask the application for a new one.', 403)
  let file: Blob | null
  try {
    file = await getDisk().get(key)
  } catch (cause) {
    log.error('storage.read_failed', { key, error: cause })
    return fileError('internal.error', 'An unexpected error occurred.', 500)
  }
  if (!file) return fileError('storage.not_found', 'File not found.', 404)

  const type = (file.type || 'application/octet-stream').toLowerCase()
  const baseType = type.split(';')[0]!.trim()
  const name = download || key.slice(key.lastIndexOf('/') + 1)
  const headers = new Headers({
    ...SECURITY_HEADERS,
    'content-type': type,
    'content-disposition': contentDisposition(!download && INLINE_TYPES.has(baseType) ? 'inline' : 'attachment', name),
    // The file is someone's upload served from the application's origin: it must never run as a page.
    'content-security-policy': "default-src 'none'; img-src 'self'; media-src 'self'; style-src 'unsafe-inline'; sandbox",
    // The URL itself is the permission: do not hand it to other sites.
    'referrer-policy': 'no-referrer',
    'cache-control': cache ? `private, max-age=${expires - now}` : 'no-store',
    'accept-ranges': 'bytes',
  })

  const size = file.size
  const range = request.headers.get('range')
  let body: Blob = file
  let status = 200
  if (range) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(range.trim())
    const start = match ? (match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]))) : NaN
    const end = match ? (match[1] && match[2] ? Math.min(Number(match[2]), size - 1) : size - 1) : NaN
    if (!match || (!match[1] && !match[2]) || !(start <= end) || start >= size) {
      headers.set('content-range', `bytes */${size}`)
      return new Response(null, { status: 416, headers })
    }
    body = file.slice(start, end + 1)
    status = 206
    headers.set('content-range', `bytes ${start}-${end}/${size}`)
  }
  headers.set('content-length', String(body.size))
  return new Response(request.method === 'HEAD' ? null : body, { status, headers })
}

// ── Upload validation ─────────────────────────────────────────────────────

const SIGNATURES: { type: string; test: (b: Uint8Array) => boolean }[] = [
  { type: 'image/png', test: (b) => [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a].every((v, i) => b[i] === v) },
  { type: 'image/jpeg', test: (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  { type: 'image/gif', test: (b) => String.fromCharCode(...b.slice(0, 6)) === 'GIF87a' || String.fromCharCode(...b.slice(0, 6)) === 'GIF89a' },
  { type: 'image/webp', test: (b) => String.fromCharCode(...b.slice(0, 4)) === 'RIFF' && String.fromCharCode(...b.slice(8, 12)) === 'WEBP' },
  { type: 'application/pdf', test: (b) => String.fromCharCode(...b.slice(0, 5)) === '%PDF-' },
  { type: 'application/zip', test: (b) => b[0] === 0x50 && b[1] === 0x4b && b[2] === 0x03 && b[3] === 0x04 },
]

const ZIP_BASED = new Set([
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  'application/vnd.oasis.opendocument.text',
  'application/vnd.oasis.opendocument.spreadsheet',
])

/** Detects the real content type from the file's leading bytes. Text files are detected as `text/plain`. */
export async function sniffContentType(file: Blob): Promise<string | null> {
  const head = new Uint8Array(await file.slice(0, 512).arrayBuffer())
  const match = SIGNATURES.find((signature) => signature.test(head))
  if (match) return match.type
  if (head.length > 0 && !head.includes(0)) {
    try {
      new TextDecoder('utf-8', { fatal: true }).decode(head.subarray(0, Math.max(0, head.length - 4)))
      return 'text/plain'
    } catch {}
  }
  return null
}

export interface UploadRules {
  maxBytes: number
  /** Allowed content types, verified against the file's bytes, not the client's claim. */
  types: string[]
}

/** Validates an uploaded file. Throws 422 `validation.failed` with the reason. Returns the detected type. */
export async function validateUpload(file: unknown, rules: UploadRules, field = 'file'): Promise<{ file: File; type: string }> {
  const fail = (code: string, message: string) => {
    throw errors.validation('upload', [{ path: field, code, message }])
  }
  if (!(file instanceof Blob)) return fail('invalid_type', 'A file is required.')
  if (file.size === 0) return fail('empty', 'The file is empty.')
  if (file.size > rules.maxBytes) return fail('too_big', `The file exceeds ${rules.maxBytes} bytes.`)
  const detected = await sniffContentType(file)
  const allowed = rules.types.some(
    (type) =>
      type === detected ||
      (detected === 'application/zip' && ZIP_BASED.has(type)) ||
      (detected === 'text/plain' && (type === 'text/csv' || type === 'text/markdown')),
  )
  if (!detected || !allowed) return fail('invalid_content', `File content is not one of: ${rules.types.join(', ')}.`)
  const declared = file.type
  return { file: file as File, type: declared && rules.types.includes(declared) ? declared : detected }
}

/** Generates a safe storage name preserving a sanitized extension. */
export function safeFileName(original: string): string {
  const ext = /\.([a-z0-9]{1,8})$/i.exec(original)?.[1]?.toLowerCase()
  return `${crypto.randomUUID()}${ext ? `.${ext}` : ''}`
}
