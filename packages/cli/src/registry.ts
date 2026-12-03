import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { FELLOW_VERSION, FellowError } from '@fellowframework/core'
import type { Provenance, VerifiedPackage } from './packages'

/**
 * A Fellow registry is a static layout, so it can live in a directory, a file share, object storage
 * or any HTTPS host:
 *
 *   index.json                       catalog: modules, versions, integrity, signer, provenance
 *   packages/<id>/<id>-<v>.tgz       signed module packages (immutable once published)
 *   keys/<fingerprint>.pem           public keys of publishers (informative: trust stays local)
 */
export interface RegistryIndex {
  format: 1
  name: string
  updatedAt: string
  modules: Record<string, RegistryModule>
}

export interface RegistryModule {
  name: string | null
  description: string | null
  versions: Record<string, RegistryVersion>
}

export interface RegistryVersion {
  fellow: string
  dependencies: Record<string, string>
  entitlements: string[]
  /** sha512 of the archive (subresource-integrity format). */
  integrity: string
  /** Fingerprint of the publisher key that signed the package. */
  signer: string
  file: string
  publishedAt: string
  provenance: Provenance | null
  yanked?: { reason: string; at: string }
}

export interface RegistryConfig {
  name: string
  location: string
  /** Environment variable holding a bearer token for HTTP registries. */
  tokenEnv?: string
}

/** Lockfile entry: exactly what was installed, so installs are reproducible and auditable. */
export interface LockEntry {
  version: string
  integrity: string
  signer: string
  registry: string
  installedAt: string
}

const isRemote = (location: string) => /^https?:\/\//.test(location)

/** Registries configured in `fellow.json` (`{"registries": {"name": "url-or-path" | {"url", "tokenEnv"}}}`). */
export function configuredRegistries(root: string): RegistryConfig[] {
  const file = join(root, 'fellow.json')
  const fromFile: RegistryConfig[] = []
  if (existsSync(file)) {
    const json = JSON.parse(readFileSync(file, 'utf8')) as { registries?: Record<string, string | { url: string; tokenEnv?: string }> }
    for (const [name, value] of Object.entries(json.registries ?? {})) {
      const location = typeof value === 'string' ? value : value.url
      fromFile.push({ name, location: isRemote(location) ? location : resolve(root, location), tokenEnv: typeof value === 'string' ? undefined : value.tokenEnv })
    }
  }
  if (process.env.FELLOW_REGISTRY) fromFile.push({ name: 'env', location: process.env.FELLOW_REGISTRY, tokenEnv: 'FELLOW_REGISTRY_TOKEN' })
  return fromFile
}

/** Resolves `--registry` (a configured name, a URL or a directory), or the first configured registry. */
export function resolveRegistry(root: string, value?: string): RegistryConfig {
  const configured = configuredRegistries(root)
  if (!value) {
    if (configured.length === 0) throw new FellowError('registry.not_configured', 'No registry configured. Add one to fellow.json ({"registries": {"name": "url-or-path"}}) or pass --registry.')
    return configured[0]!
  }
  const named = configured.find((registry) => registry.name === value)
  if (named) return named
  if (isRemote(value)) return { name: value, location: value, tokenEnv: 'FELLOW_REGISTRY_TOKEN' }
  return { name: value, location: isAbsolute(value) ? value : resolve(root, value) }
}

function assertTransport(location: string): void {
  const url = new URL(location)
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  if (url.protocol !== 'https:' && !local) throw new FellowError('registry.insecure', `Registry ${location} must use HTTPS.`)
}

async function fetchRegistry(registry: RegistryConfig, path: string): Promise<Response> {
  assertTransport(registry.location)
  const token = registry.tokenEnv ? process.env[registry.tokenEnv] : undefined
  const response = await fetch(new URL(path, registry.location.endsWith('/') ? registry.location : `${registry.location}/`), {
    headers: token ? { authorization: `Bearer ${token}` } : {},
    redirect: 'error',
  })
  if (response.status === 401 || response.status === 403) throw new FellowError('registry.unauthorized', `Registry ${registry.name} refused the request (${response.status}).${registry.tokenEnv ? ` Set ${registry.tokenEnv}.` : ''}`)
  if (!response.ok) throw new FellowError('registry.unavailable', `Registry ${registry.name} answered ${response.status} for ${path}.`)
  return response
}

export async function readIndex(registry: RegistryConfig): Promise<RegistryIndex> {
  let index: RegistryIndex
  if (isRemote(registry.location)) index = (await (await fetchRegistry(registry, 'index.json')).json()) as RegistryIndex
  else {
    const file = join(registry.location, 'index.json')
    if (!existsSync(file)) throw new FellowError('registry.not_found', `No registry at ${registry.location} (index.json missing). Create one with \`fellow registry:init\`.`)
    index = JSON.parse(readFileSync(file, 'utf8')) as RegistryIndex
  }
  if (index.format !== 1 || typeof index.modules !== 'object') throw new FellowError('registry.invalid', `Registry ${registry.name} has an unsupported index format.`)
  return index
}

/** Downloads (or locates) a package file into a temporary path. */
export async function fetchPackage(registry: RegistryConfig, file: string): Promise<{ path: string; cleanup: () => void }> {
  if (file.split('/').includes('..') || isAbsolute(file)) throw new FellowError('registry.invalid', `Unsafe package path in index: ${file}.`)
  const dir = mkdtempSync(join(tmpdir(), 'fellow-registry-'))
  const target = join(dir, file.split('/').pop()!)
  if (isRemote(registry.location)) writeFileSync(target, Buffer.from(await (await fetchRegistry(registry, file)).arrayBuffer()))
  else copyFileSync(join(registry.location, file), target)
  return { path: target, cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

export function initRegistry(dir: string, name: string): RegistryIndex {
  if (existsSync(join(dir, 'index.json'))) throw new FellowError('registry.exists', `A registry already exists at ${dir}.`)
  mkdirSync(join(dir, 'packages'), { recursive: true })
  mkdirSync(join(dir, 'keys'), { recursive: true })
  const index: RegistryIndex = { format: 1, name, updatedAt: new Date().toISOString(), modules: {} }
  writeIndex(dir, index)
  return index
}

function writeIndex(dir: string, index: RegistryIndex): void {
  index.updatedAt = new Date().toISOString()
  const temporary = join(dir, `.index-${process.pid}.json`)
  writeFileSync(temporary, `${JSON.stringify(index, null, 2)}\n`)
  renameSync(temporary, join(dir, 'index.json')) // atomic: readers never see a partial index
}

function writable(registry: RegistryConfig): string {
  if (isRemote(registry.location)) throw new FellowError('registry.read_only', `Registry ${registry.name} is served over HTTP and is read-only here. Publish to its directory, then sync it to the host.`)
  return registry.location
}

export interface PublishCheck {
  problems: string[]
}

/**
 * Adds a verified, signed package to a directory registry. Published versions are immutable;
 * dependencies must already be published with a compatible version.
 */
export function publishPackage(registry: RegistryConfig, verified: VerifiedPackage, archive: string): { file: string; index: RegistryIndex } {
  const dir = writable(registry)
  const index = JSON.parse(readFileSync(join(dir, 'index.json'), 'utf8')) as RegistryIndex
  const { id, version, fellow, dependencies, entitlements, name, description } = verified.manifest.module
  if (!verified.signed || !verified.signer || !verified.signerKey) throw new FellowError('registry.unsigned', 'Only signed packages can be published.')
  if (index.modules[id]?.versions[version]) throw new FellowError('registry.version_exists', `${id}@${version} is already published. Published versions are immutable: bump the version.`)
  for (const [dependency, range] of Object.entries(dependencies)) {
    const versions = Object.entries(index.modules[dependency]?.versions ?? {}).filter(([, entry]) => !entry.yanked).map(([v]) => v)
    if (!versions.some((candidate) => Bun.semver.satisfies(candidate, range))) {
      throw new FellowError('registry.dependency_missing', `Dependency ${dependency}@${range} is not published in ${registry.name}. Publish it first.`)
    }
  }
  const file = `packages/${id}/${id}-${version}.tgz`
  mkdirSync(join(dir, 'packages', id), { recursive: true })
  copyFileSync(archive, join(dir, file))
  const keyFile = join(dir, 'keys', `${verified.signer}.pem`)
  if (!existsSync(keyFile)) writeFileSync(keyFile, verified.signerKey)
  const entry: RegistryModule = index.modules[id] ?? { name: name ?? null, description: description ?? null, versions: {} }
  entry.name = name ?? entry.name
  entry.description = description ?? entry.description
  entry.versions[version] = {
    fellow,
    dependencies,
    entitlements,
    integrity: verified.integrity,
    signer: verified.signer,
    file,
    publishedAt: new Date().toISOString(),
    provenance: verified.manifest.provenance ?? null,
  }
  index.modules[id] = entry
  writeIndex(dir, index)
  return { file, index }
}

/** Marks a version as yanked: it stays downloadable for existing lockfiles but is never chosen again. */
export function yankVersion(registry: RegistryConfig, id: string, version: string, reason: string): void {
  const dir = writable(registry)
  const index = JSON.parse(readFileSync(join(dir, 'index.json'), 'utf8')) as RegistryIndex
  const entry = index.modules[id]?.versions[version]
  if (!entry) throw new FellowError('registry.version_not_found', `${id}@${version} is not published in ${registry.name}.`)
  entry.yanked = { reason, at: new Date().toISOString() }
  writeIndex(dir, index)
}

export interface Resolution {
  version: string
  entry: RegistryVersion
}

/**
 * Picks the highest version that satisfies the range, is not yanked and supports this framework version.
 * Throws with the reasons when none does.
 */
export function resolveVersion(index: RegistryIndex, id: string, range = '*', framework = FELLOW_VERSION): Resolution {
  const module = index.modules[id]
  if (!module) throw new FellowError('registry.module_not_found', `Module "${id}" is not in registry ${index.name}.`)
  const all = Object.entries(module.versions).sort(([a], [b]) => Bun.semver.order(b, a))
  const inRange = all.filter(([version]) => Bun.semver.satisfies(version, range))
  const usable = inRange.filter(([, entry]) => !entry.yanked)
  const compatible = usable.filter(([, entry]) => Bun.semver.satisfies(framework, entry.fellow))
  if (compatible.length > 0) return { version: compatible[0]![0], entry: compatible[0]![1] }
  const reasons =
    inRange.length === 0
      ? `no version matches ${range} (published: ${all.map(([v]) => v).join(', ')})`
      : usable.length === 0
        ? `every version matching ${range} was yanked`
        : `no version matching ${range} supports Fellow ${framework} (they need ${[...new Set(usable.map(([, entry]) => entry.fellow))].join(', ')})`
  throw new FellowError('registry.no_compatible_version', `Cannot install ${id}: ${reasons}.`, { details: { id, range, framework } })
}

export function readLock(root: string): Record<string, LockEntry> {
  const file = join(root, 'fellow.lock.json')
  return existsSync(file) ? ((JSON.parse(readFileSync(file, 'utf8')) as { modules?: Record<string, LockEntry> }).modules ?? {}) : {}
}

export function writeLock(root: string, modules: Record<string, LockEntry>): void {
  const sorted = Object.fromEntries(Object.entries(modules).sort(([a], [b]) => a.localeCompare(b)))
  writeFileSync(join(root, 'fellow.lock.json'), `${JSON.stringify({ format: 1, modules: sorted }, null, 2)}\n`)
}

/** Minimal read-only HTTP server for a directory registry (private registries on an internal network). */
export function serveRegistry(dir: string, options: { port?: number; hostname?: string; token?: string } = {}) {
  const root = resolve(dir)
  return Bun.serve({
    port: options.port ?? 4873,
    hostname: options.hostname ?? '127.0.0.1',
    fetch(request) {
      if (request.method !== 'GET' && request.method !== 'HEAD') return new Response('Method not allowed', { status: 405 })
      if (options.token && request.headers.get('authorization') !== `Bearer ${options.token}`) return new Response('Unauthorized', { status: 401 })
      const path = decodeURIComponent(new URL(request.url).pathname).replace(/^\/+/, '')
      const allowed = path === 'index.json' || /^packages\/[a-z][a-z0-9_]*\/[a-z][a-z0-9_]*-[0-9][\w.+-]*\.tgz$/.test(path) || /^keys\/[0-9a-f]{16}\.pem$/.test(path)
      if (!allowed || path.split('/').includes('..')) return new Response('Not found', { status: 404 })
      const file = Bun.file(join(root, path))
      return file.exists().then((exists) =>
        exists ? new Response(file, { headers: { 'cache-control': path === 'index.json' ? 'no-cache' : 'public, max-age=31536000, immutable' } }) : new Response('Not found', { status: 404 }),
      )
    },
  })
}

export function listKeys(dir: string): string[] {
  const keys = join(dir, 'keys')
  return existsSync(keys) ? readdirSync(keys).filter((file) => file.endsWith('.pem')).map((file) => file.slice(0, -4)) : []
}
