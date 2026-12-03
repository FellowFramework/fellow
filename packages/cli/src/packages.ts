import { createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify, type KeyObject } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { FellowError } from '@fellowframework/core'

/** Format of `fellow-package.json`, the signed description of a module package. */
export interface PackageManifest {
  format: 1
  module: { id: string; version: string; fellow: string; dependencies: Record<string, string>; name?: string; description?: string; entitlements: string[] }
  /** Path inside the module directory → SHA-256. Every file of the package is listed; nothing else may be present. */
  files: Record<string, string>
  /** Public contract surface of the module (routes, pages, events, permissions...), for compatibility checks. */
  contracts?: Record<string, Record<string, string>>
  /** Where the package was built from. Covered by the signature, copied to registry indexes. */
  provenance?: Provenance
  createdAt: string
}

export interface Provenance {
  /** Repository URL without credentials, or null outside git. */
  repository: string | null
  commit: string | null
  /** True when the working tree had uncommitted changes. */
  dirty: boolean
  /** Tool that built the package. */
  builder: string
}

export interface VerifiedPackage {
  manifest: PackageManifest
  /** Directory where the package was extracted (temporary). */
  dir: string
  signed: boolean
  /** Fingerprint of the key that signed it. */
  signer: string | null
  /** Public key (PEM) that signed it. */
  signerKey: string | null
  /** Subresource-integrity hash of the archive (sha512), for registries and lockfiles. */
  integrity: string
}

const EXCLUDED = new Set(['node_modules', '.DS_Store', '.tmp', 'storage'])
const sha256 = (data: Uint8Array | string) => new Bun.CryptoHasher('sha256').update(data).digest('hex')

function walk(dir: string, base = dir): string[] {
  const out: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (EXCLUDED.has(entry.name) || entry.name.startsWith('.tmp-')) continue
    const full = join(dir, entry.name)
    if (entry.isSymbolicLink()) throw new FellowError('package.symlink', `Symbolic links are not allowed in packages: ${relative(base, full)}.`)
    if (entry.isDirectory()) out.push(...walk(full, base))
    else if (entry.isFile()) out.push(relative(base, full).split('\\').join('/'))
  }
  return out.sort()
}

async function run(cmd: string[], cwd?: string): Promise<string> {
  const child = Bun.spawn(cmd, { cwd, stdout: 'pipe', stderr: 'pipe' })
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
  if (code !== 0) throw new FellowError('package.tar_failed', `${cmd[0]} failed: ${stderr.trim() || stdout.trim()}`)
  return stdout
}

/** Fingerprint of a public key (sha256 of its DER encoding, first 16 hex characters). */
export function keyFingerprint(key: KeyObject): string {
  return sha256(key.export({ type: 'spki', format: 'der' }) as Buffer).slice(0, 16)
}

export function generateSigningKey(dir: string, name: string): { privateKey: string; publicKey: string; fingerprint: string } {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  mkdirSync(dir, { recursive: true })
  const privatePath = join(dir, `${name}.key.pem`)
  const publicPath = join(dir, `${name}.pub.pem`)
  if (existsSync(privatePath)) throw new FellowError('package.key_exists', `${privatePath} already exists.`)
  writeFileSync(privatePath, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 })
  writeFileSync(publicPath, publicKey.export({ type: 'spki', format: 'pem' }))
  return { privateKey: privatePath, publicKey: publicPath, fingerprint: keyFingerprint(publicKey) }
}

/**
 * Packs a module directory into `<id>-<version>.tgz`: the module files under `module/`, plus
 * `fellow-package.json` (SHA-256 of every file) and, when a key is given, `fellow-package.sig` (Ed25519).
 */
export async function packModule(moduleDir: string, manifest: PackageManifest['module'], outDir: string, signingKey?: string, contracts?: PackageManifest['contracts'], provenance?: Provenance): Promise<{ archive: string; integrity: string; files: number; signed: boolean }> {
  const files: Record<string, string> = {}
  for (const file of walk(moduleDir)) files[file] = sha256(readFileSync(join(moduleDir, file)))
  const description: PackageManifest = { format: 1, module: manifest, files, ...(contracts && { contracts }), ...(provenance && { provenance }), createdAt: new Date().toISOString() }
  const staging = mkdtempSync(join(tmpdir(), 'fellow-pack-'))
  try {
    cpSync(moduleDir, join(staging, 'module'), { recursive: true, filter: (source) => !EXCLUDED.has(source.split(/[\\/]/).pop()!) })
    const json = `${JSON.stringify(description, null, 2)}\n`
    writeFileSync(join(staging, 'fellow-package.json'), json)
    if (signingKey) {
      const key = createPrivateKey(readFileSync(signingKey))
      writeFileSync(join(staging, 'fellow-package.sig'), sign(null, Buffer.from(json), key).toString('base64'))
    }
    mkdirSync(outDir, { recursive: true })
    const archive = join(outDir, `${manifest.id}-${manifest.version}.tgz`)
    await run(['tar', '-czf', archive, '-C', staging, '.'])
    const integrity = `sha512-${new Bun.CryptoHasher('sha512').update(readFileSync(archive)).digest('base64')}`
    return { archive, integrity, files: Object.keys(files).length, signed: !!signingKey }
  } finally {
    rmSync(staging, { recursive: true, force: true })
  }
}

/** Public keys trusted to sign packages: `.fellow/trust/*.pem` in the project, plus explicit ones. */
export function trustedKeys(root: string, extra: string[] = []): KeyObject[] {
  const dir = join(root, '.fellow', 'trust')
  const files = [...(existsSync(dir) ? readdirSync(dir).filter((file) => file.endsWith('.pem')).map((file) => join(dir, file)) : []), ...extra]
  return files.map((file) => createPublicKey(readFileSync(file)))
}

/**
 * Extracts and verifies a package: safe paths only (no absolute paths, `..`, links or devices),
 * every file listed with a matching SHA-256 and nothing unlisted, and the signature against trusted keys.
 * Unsigned packages are rejected unless `allowUnsigned`.
 */
export async function verifyPackage(archive: string, keys: KeyObject[], options: { allowUnsigned?: boolean } = {}): Promise<VerifiedPackage> {
  if (!existsSync(archive)) throw new FellowError('package.not_found', `Package ${archive} not found.`)
  // Names from -t (portable across GNU and BSD tar), entry types from the first column of -tv (same order).
  const names = (await run(['tar', '-tzf', archive])).split('\n').filter(Boolean)
  const types = (await run(['tar', '-tvzf', archive])).split('\n').filter(Boolean).map((line) => line[0])
  for (const [index, name] of names.entries()) {
    const type = types[index]
    if (type !== '-' && type !== 'd') throw new FellowError('package.unsafe_entry', `Package contains a link or special file: ${name}.`)
    const clean = name.replace(/^\.\//, '')
    if (clean.startsWith('/') || clean.split('/').includes('..')) throw new FellowError('package.unsafe_entry', `Package contains an unsafe path: ${name}.`)
  }
  const dir = mkdtempSync(join(tmpdir(), 'fellow-verify-'))
  try {
    await run(['tar', '-xzf', archive, '-C', dir, '--no-same-owner', '--no-same-permissions'])
    const jsonPath = join(dir, 'fellow-package.json')
    if (!existsSync(jsonPath)) throw new FellowError('package.invalid', 'fellow-package.json is missing.')
    const json = readFileSync(jsonPath)
    const manifest = JSON.parse(json.toString()) as PackageManifest
    if (manifest.format !== 1 || !manifest.module?.id || !manifest.files) throw new FellowError('package.invalid', 'fellow-package.json is not a valid package description.')

    let signer: string | null = null
    let signerKey: string | null = null
    const sigPath = join(dir, 'fellow-package.sig')
    if (existsSync(sigPath)) {
      const signature = Buffer.from(readFileSync(sigPath, 'utf8'), 'base64')
      const key = keys.find((candidate) => verify(null, json, candidate, signature))
      if (!key) throw new FellowError('package.untrusted_signature', 'The package signature does not match any trusted key (.fellow/trust/*.pem or --key).')
      signer = keyFingerprint(key)
      signerKey = key.export({ type: 'spki', format: 'pem' }).toString()
    } else if (!options.allowUnsigned) {
      throw new FellowError('package.unsigned', 'The package is not signed. Pass --allow-unsigned only for packages you built yourself.')
    }

    const moduleDir = join(dir, 'module')
    const present = existsSync(moduleDir) ? walk(moduleDir) : []
    const listed = Object.keys(manifest.files).sort()
    const extra = present.filter((file) => !(file in manifest.files))
    const missing = listed.filter((file) => !present.includes(file))
    if (extra.length || missing.length) throw new FellowError('package.integrity', 'Package files do not match fellow-package.json.', { details: { extra, missing } })
    const altered = listed.filter((file) => sha256(readFileSync(join(moduleDir, file))) !== manifest.files[file])
    if (altered.length) throw new FellowError('package.integrity', `Files were altered after packing: ${altered.join(', ')}.`, { details: { altered } })
    const integrity = `sha512-${new Bun.CryptoHasher('sha512').update(readFileSync(archive)).digest('base64')}`
    return { manifest, dir, signed: signer !== null, signer, signerKey, integrity }
  } catch (cause) {
    rmSync(dir, { recursive: true, force: true })
    throw cause
  }
}

/** Installs a verified package into `modules/<id>`. Replaces an older version only when `upgrade` is set. */
export function installPackage(root: string, verified: VerifiedPackage, options: { upgrade?: boolean; currentVersion?: string | null } = {}): { path: string; replaced: string | null } {
  const { id, version } = verified.manifest.module
  const target = join(root, 'modules', id)
  let replaced: string | null = null
  if (existsSync(target)) {
    const current = options.currentVersion
    if (!options.upgrade) throw new FellowError('package.exists', `modules/${id} already exists${current ? ` (${current})` : ''}. Use --upgrade to replace it with ${version}.`)
    if (current && Bun.semver.order(version, current) <= 0) throw new FellowError('module.downgrade', `Package ${version} is not newer than modules/${id} (${current}).`)
    replaced = current ?? 'unknown'
    rmSync(target, { recursive: true, force: true })
  }
  cpSync(join(verified.dir, 'module'), target, { recursive: true })
  rmSync(verified.dir, { recursive: true, force: true })
  return { path: `modules/${id}`, replaced }
}

export function isDirectory(path: string): boolean {
  return existsSync(path) && statSync(path).isDirectory()
}

export type Bump = 'major' | 'minor' | 'patch' | 'none'
const RANK: Record<Bump, number> = { none: 0, patch: 1, minor: 2, major: 3 }

/** Version bump between two versions. Before 1.0.0 a minor bump counts as major (semver: anything may change). */
export function bumpOf(previous: string, next: string): Bump {
  const [a, b] = [previous, next].map((v) => v.split(/[.-]/).slice(0, 3).map(Number)) as [number[], number[]]
  if (b[0]! !== a[0]!) return b[0]! > a[0]! ? 'major' : 'none'
  if (b[1]! !== a[1]!) return b[1]! > a[1]! ? (a[0] === 0 ? 'major' : 'minor') : 'none'
  if (b[2]! !== a[2]!) return b[2]! > a[2]! ? (a[0] === 0 ? 'minor' : 'patch') : 'none'
  return 'none'
}

export interface ContractDelta {
  kind: string
  id: string
  change: 'added' | 'removed' | 'changed'
}

/** Compares two contract surfaces. Removing a contract is breaking (major); adding or changing one needs at least minor. */
export function contractDelta(before: PackageManifest['contracts'] = {}, after: PackageManifest['contracts'] = {}): { changes: ContractDelta[]; required: Bump } {
  const changes: ContractDelta[] = []
  for (const kind of new Set([...Object.keys(before), ...Object.keys(after)])) {
    const a = before[kind] ?? {}
    const b = after[kind] ?? {}
    for (const id of Object.keys(b)) if (!(id in a)) changes.push({ kind, id, change: 'added' })
    else if (a[id] !== b[id]) changes.push({ kind, id, change: 'changed' })
    for (const id of Object.keys(a)) if (!(id in b)) changes.push({ kind, id, change: 'removed' })
  }
  const required: Bump = changes.some((c) => c.change === 'removed') ? 'major' : changes.length > 0 ? 'minor' : 'patch'
  return { changes, required }
}

export function bumpSatisfies(actual: Bump, required: Bump): boolean {
  return RANK[actual] >= RANK[required]
}

/** Reads `fellow-package.json` of an archive without verifying it (for comparing with a previous release you built). */
export async function readPackageManifest(archive: string): Promise<PackageManifest> {
  const json = await run(['tar', '-xzOf', archive, './fellow-package.json']).catch(() => run(['tar', '-xzOf', archive, 'fellow-package.json']))
  return JSON.parse(json) as PackageManifest
}

/** Provenance of a build from the git checkout at `root` (credentials are stripped from the remote URL). */
export async function gitProvenance(root: string, builder: string): Promise<Provenance> {
  const git = async (...args: string[]) => {
    const child = Bun.spawn(['git', ...args], { cwd: root, stdout: 'pipe', stderr: 'ignore' })
    const [out, code] = await Promise.all([new Response(child.stdout).text(), child.exited])
    return code === 0 ? out.trim() : null
  }
  const commit = await git('rev-parse', 'HEAD').catch(() => null)
  const remote = commit ? await git('remote', 'get-url', 'origin').catch(() => null) : null
  const status = commit ? await git('status', '--porcelain').catch(() => null) : null
  return {
    repository: remote ? remote.replace(/\/\/[^/@]+@/, '//') : null,
    commit,
    dirty: !!status,
    builder,
  }
}
