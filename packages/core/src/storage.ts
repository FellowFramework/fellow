import { mkdir, readdir, rm, stat } from 'node:fs/promises'
import { dirname, join, resolve, sep } from 'node:path'
import { getContext } from './context'
import { FellowError, errors } from './errors'

export type StorageData = Blob | ArrayBuffer | Uint8Array | string

export interface StorageDisk {
  put(path: string, data: StorageData, options?: { contentType?: string }): Promise<void>
  /** Returns the file, or null when it does not exist. */
  get(path: string): Promise<Blob | null>
  exists(path: string): Promise<boolean>
  delete(path: string): Promise<void>
  /** Lists file paths under a prefix. */
  list(prefix: string): Promise<string[]>
  /** Temporary URL for direct download, when the disk supports it (S3). */
  temporaryUrl?(path: string, expiresInSeconds: number): string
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
      return (await file.exists()) ? new Blob([await file.arrayBuffer()], { type: file.type }) : null
    },
    exists: (path) => client.file(path).exists(),
    async delete(path) {
      await client.file(path).delete()
    },
    async list(prefix) {
      const result = await client.list({ prefix })
      return (result.contents ?? []).map((entry) => entry.key).sort()
    },
    temporaryUrl: (path, expiresIn) => client.presign(path, { expiresIn }),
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
    temporaryUrl(path: string, expiresInSeconds = 300) {
      const current = getDisk()
      if (!current.temporaryUrl) throw new FellowError('storage.unsupported', 'This disk does not support temporary URLs.')
      return current.temporaryUrl(p(path), expiresInSeconds)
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
