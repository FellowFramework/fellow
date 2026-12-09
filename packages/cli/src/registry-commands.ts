import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { FELLOW_VERSION, FellowError, type Diagnostic } from '@fellowframework/core'
import { loadProject, validateProject } from '@fellowframework/core/project'
import { fileDigest, findApproval } from './agent/approvals'
import { installPackage, keyFingerprint, trustedKeys, verifyPackage } from './packages'
import {
  fetchPackage,
  initRegistry,
  readIndex,
  readLock,
  resolveRegistry,
  resolveVersion,
  serveRegistry,
  writeLock,
  yankVersion,
  publishPackage,
  configuredRegistries,
} from './registry'
import { EXIT, UsageError, listenFailure, paint, parsePort, requireArg, type Command } from './runtime'
import { createPublicKey } from 'node:crypto'

const registryOption = { name: 'registry', type: 'string' as const, description: 'Registry name from fellow.json, a URL or a directory. Default: the first configured.' }

function parseSpec(spec: string): { id: string; range: string } {
  const at = spec.indexOf('@')
  const id = at === -1 ? spec : spec.slice(0, at)
  const range = at === -1 ? '*' : spec.slice(at + 1)
  if (!/^[a-z][a-z0-9_]*$/.test(id) || !range) throw new UsageError(`Expected <module>[@range], got "${spec}".`)
  return { id, range }
}

const isInteractive = (json: boolean) => !json && process.stdin.isTTY && process.stdout.isTTY && process.env.FELLOW_INVOKER !== 'mcp'

export const registryCommands: Command[] = [
  {
    name: 'registry:init',
    summary: 'Create an empty module registry in a directory (serve it with registry:serve or any static host).',
    usage: 'fellow registry:init <dir> [--name company]',
    options: [{ name: 'name', type: 'string', description: 'Registry name shown in catalogs. Default: the directory name.' }],
    mutates: true,
    async run(context) {
      const dir = resolve(context.root, requireArg(context, 0, 'dir'))
      const index = initRegistry(dir, String(context.flags.name ?? dir.split('/').pop()))
      return { data: { dir, name: index.name }, text: `Registry "${index.name}" created at ${dir}.\nAdd it to fellow.json: {"registries": {"${index.name}": "${relative(context.root, dir) || '.'}"}}` }
    },
  },
  {
    name: 'registry:serve',
    summary: 'Serve a directory registry over HTTP, read-only, optionally behind a bearer token (FELLOW_REGISTRY_TOKEN).',
    usage: 'fellow registry:serve <dir> [--port 4873] [--host 127.0.0.1]',
    options: [
      { name: 'port', type: 'string', description: 'Port. Default: 4873.' },
      { name: 'host', type: 'string', description: 'Interface. Default: 127.0.0.1 (put a TLS proxy in front for remote access).' },
    ],
    async run(context) {
      const dir = resolve(context.root, requireArg(context, 0, 'dir'))
      if (!existsSync(join(dir, 'index.json'))) throw new UsageError(`No registry at ${dir}. Run \`fellow registry:init ${dir}\`.`)
      const port = parsePort(context.flags.port, 4873)
      const hostname = String(context.flags.host ?? '127.0.0.1')
      let server: ReturnType<typeof serveRegistry>
      try {
        server = serveRegistry(dir, { port, hostname, token: process.env.FELLOW_REGISTRY_TOKEN })
      } catch (cause) {
        const failed = listenFailure(cause, { command: 'fellow registry:serve', hostname, port })
        if (failed) return failed
        throw cause
      }
      if (!context.json) console.log(`Serving ${dir} at ${server.url} ${process.env.FELLOW_REGISTRY_TOKEN ? '(token required)' : paint.yellow('(no token)')} · Ctrl+C to stop`)
      await new Promise<void>((done) => {
        process.once('SIGINT', done)
        process.once('SIGTERM', done)
      })
      server.stop()
      return { data: { stopped: true } }
    },
  },
  {
    name: 'registry:trust',
    summary: "Trust a publisher key from a registry (copies it to .fellow/trust). Interactive only: trust is a human decision.",
    usage: 'fellow registry:trust <fingerprint> [--registry]',
    options: [registryOption],
    mutates: true,
    async run(context) {
      const fingerprint = requireArg(context, 0, 'fingerprint')
      if (!/^[0-9a-f]{16}$/.test(fingerprint)) throw new UsageError('A key fingerprint has 16 hexadecimal characters (see `fellow catalog --json`).')
      if (!isInteractive(context.json)) {
        return { exitCode: EXIT.USAGE, diagnostics: [{ id: 'FW-APPROVAL-002', severity: 'error', rule: 'approvals-are-human', message: 'Trusting a publisher key must be done interactively by a person.', suggestion: `Ask a human to run \`fellow registry:trust ${fingerprint}\`.` }] }
      }
      const registry = resolveRegistry(context.root, context.flags.registry ? String(context.flags.registry) : undefined)
      const { path, cleanup } = await fetchPackage(registry, `keys/${fingerprint}.pem`).catch(() => {
        throw new UsageError(`Registry ${registry.name} has no key ${fingerprint}.`)
      })
      try {
        const pem = readFileSync(path, 'utf8')
        if (keyFingerprint(createPublicKey(pem)) !== fingerprint) throw new FellowError('registry.key_mismatch', 'The key served by the registry does not match its fingerprint.')
        console.log(`${paint.bold('Trust publisher key')} ${fingerprint} from ${registry.name}?\nPackages signed by this key will install without further questions. Type "trust" to confirm:`)
        const answer = (await new Promise<string>((done) => process.stdin.once('data', (chunk) => done(String(chunk))))).trim()
        if (answer !== 'trust') return { exitCode: EXIT.FAILED, text: 'Not trusted.' }
        mkdirSync(join(context.root, '.fellow', 'trust'), { recursive: true })
        writeFileSync(join(context.root, '.fellow', 'trust', `${fingerprint}.pem`), pem)
        return { data: { trusted: fingerprint }, text: `${paint.green('Trusted')} ${fingerprint} (.fellow/trust/${fingerprint}.pem). Commit it so the team and CI trust the same publishers.` }
      } finally {
        cleanup()
      }
    },
  },
  {
    name: 'module:publish',
    summary: 'Publish a signed module package to a directory registry. Needs `fellow approve module.publish <package.tgz>`.',
    usage: 'fellow module:publish <package.tgz> [--registry] [--key publisher.pub.pem]',
    options: [registryOption, { name: 'key', type: 'string', description: 'Public key that signed the package, if not in .fellow/trust.' }],
    mutates: true,
    async run(context) {
      const archive = resolve(context.root, requireArg(context, 0, 'package'))
      const target = relative(context.root, archive)
      const registry = resolveRegistry(context.root, context.flags.registry ? String(context.flags.registry) : undefined)
      const own = context.flags.key ? [resolve(context.root, String(context.flags.key))] : []
      // The publisher's own public keys (from `fellow module:keygen`) verify their packages.
      const keysDir = join(context.root, '.fellow', 'keys')
      const local = existsSync(keysDir) ? readdirSync(keysDir).filter((file) => file.endsWith('.pub.pem')).map((file) => join(keysDir, file)) : []
      const verified = await verifyPackage(archive, trustedKeys(context.root, [...own, ...local]))
      try {
        if (!findApproval(context.root, 'module.publish', target, fileDigest(context.root, target) ?? '')) {
          return {
            exitCode: EXIT.FAILED,
            diagnostics: [{ id: 'FW-APPROVAL-001', severity: 'error', rule: 'approval-required', message: `Publishing ${verified.manifest.module.id}@${verified.manifest.module.version} needs a human approval.`, suggestion: `Ask a person to run \`fellow approve module.publish ${target}\`.`, data: { action: 'module.publish', target } }],
          }
        }
        const { file } = publishPackage(registry, verified, archive)
        const { id, version } = verified.manifest.module
        return {
          data: { registry: registry.name, module: id, version, file, integrity: verified.integrity, signer: verified.signer, provenance: verified.manifest.provenance ?? null },
          text: `${paint.green('Published')} ${id}@${version} to ${registry.name} (${file})\nsigner ${verified.signer} · ${verified.integrity.slice(0, 30)}…${verified.manifest.provenance?.dirty ? `\n${paint.yellow('Built from a working tree with uncommitted changes.')}` : ''}`,
        }
      } finally {
        rmSync(verified.dir, { recursive: true, force: true })
      }
    },
  },
  {
    name: 'module:install',
    summary: 'Install a module from a registry: picks the highest compatible version, checks integrity and signature, records fellow.lock.json.',
    usage: 'fellow module:install <id>[@range] [--registry] [--upgrade]',
    options: [registryOption, { name: 'upgrade', type: 'boolean', description: 'Replace an installed older version.' }],
    mutates: true,
    async run(context) {
      const { id, range } = parseSpec(requireArg(context, 0, 'module'))
      const registry = resolveRegistry(context.root, context.flags.registry ? String(context.flags.registry) : undefined)
      const index = await readIndex(registry)
      const { version, entry } = resolveVersion(index, id, range)
      const project = await loadProject(context.root)
      const current = project.modules.find((module) => module.id === id)?.manifest?.version ?? null
      if (current === version) return { data: { module: id, version, unchanged: true }, text: `${id}@${version} is already installed.` }
      if (current && !context.flags.upgrade) throw new UsageError(`modules/${id} is at ${current}. Use --upgrade to install ${version}.`)
      const missing = Object.entries(entry.dependencies).filter(([dependency, wanted]) => {
        const have = project.modules.find((module) => module.id === dependency)?.manifest?.version
        return !have || !Bun.semver.satisfies(have, wanted)
      })
      if (missing.length > 0) {
        return {
          exitCode: EXIT.FAILED,
          diagnostics: missing.map(([dependency, wanted]) => ({ id: 'FW-REG-001', severity: 'error' as const, rule: 'registry-dependencies', message: `${id}@${version} needs ${dependency}@${wanted}.`, suggestion: `Install it first: \`fellow module:install ${dependency}@${wanted}\`.` })),
        }
      }
      const download = await fetchPackage(registry, entry.file)
      try {
        const integrity = `sha512-${new Bun.CryptoHasher('sha512').update(readFileSync(download.path)).digest('base64')}`
        if (integrity !== entry.integrity) {
          return { exitCode: EXIT.FAILED, diagnostics: [{ id: 'FW-REG-002', severity: 'error', rule: 'registry-integrity', message: `The package served for ${id}@${version} does not match the integrity recorded in the registry index.`, suggestion: 'Do not install it. Report it to the registry operator.' }] }
        }
        // Trust is local: the registry's keys directory is never trusted implicitly.
        const verified = await verifyPackage(download.path, trustedKeys(context.root)).catch((cause: FellowError) => {
          if (cause.code === 'package.untrusted_signature') {
            throw new FellowError('registry.untrusted', `${id}@${version} is signed by ${entry.signer}, a key this project does not trust. A person can trust it with \`fellow registry:trust ${entry.signer}\`.`)
          }
          throw cause
        })
        if (verified.signer !== entry.signer || verified.manifest.module.id !== id || verified.manifest.module.version !== version) {
          rmSync(verified.dir, { recursive: true, force: true })
          return { exitCode: EXIT.FAILED, diagnostics: [{ id: 'FW-REG-002', severity: 'error', rule: 'registry-integrity', message: `The package for ${id}@${version} does not match its index entry (id, version or signer).`, suggestion: 'Do not install it. Report it to the registry operator.' }] }
        }
        const result = installPackage(context.root, verified, { upgrade: !!context.flags.upgrade, currentVersion: current })
        const lock = readLock(context.root)
        lock[id] = { version, integrity, signer: entry.signer, registry: registry.name, installedAt: new Date().toISOString() }
        writeLock(context.root, lock)
        const after = validateProject(await loadProject(context.root)).filter((d) => d.module === id && d.severity === 'error')
        return {
          exitCode: after.length ? EXIT.FAILED : EXIT.OK,
          diagnostics: after,
          data: { module: id, version, registry: registry.name, signer: entry.signer, replaced: result.replaced, provenance: entry.provenance },
          text: `${paint.green('Installed')} ${id}@${version} from ${registry.name}${result.replaced ? ` (replaced ${result.replaced})` : ''}. Recorded in fellow.lock.json.\nNext: \`fellow migrate\`, then \`fellow module:activate ${id} --tenant <tenant>\`.`,
        }
      } finally {
        download.cleanup()
      }
    },
  },
  {
    name: 'module:yank',
    summary: 'Withdraw a published version from new installs (existing lockfiles still resolve it).',
    usage: 'fellow module:yank <id>@<version> --reason "..." [--registry]',
    options: [registryOption, { name: 'reason', type: 'string', description: 'Why (shown to consumers).' }],
    mutates: true,
    async run(context) {
      const { id, range } = parseSpec(requireArg(context, 0, 'module@version'))
      if (!/^\d+\.\d+\.\d+(-[\w.]+)?$/.test(range)) throw new UsageError('Give an exact version: <id>@<version>.')
      if (!context.flags.reason) throw new UsageError('Missing --reason.')
      const registry = resolveRegistry(context.root, context.flags.registry ? String(context.flags.registry) : undefined)
      yankVersion(registry, id, range, String(context.flags.reason))
      return { data: { module: id, version: range, yanked: true }, text: `${id}@${range} yanked from ${registry.name}.` }
    },
  },
  {
    name: 'catalog',
    summary: 'Module catalog of a registry: description, latest compatible version, installed version, publisher.',
    usage: 'fellow catalog [term] [--registry] [--all]',
    options: [registryOption, { name: 'all', type: 'boolean', description: 'Include modules without a version compatible with this Fellow.' }],
    async run(context) {
      const registry = resolveRegistry(context.root, context.flags.registry ? String(context.flags.registry) : undefined)
      const index = await readIndex(registry)
      const term = context.args.join(' ').toLowerCase()
      const project = existsSync(join(context.root, 'modules')) ? await loadProject(context.root) : null
      const lock = readLock(context.root)
      const entries = Object.entries(index.modules)
        .filter(([id, module]) => !term || `${id} ${module.name ?? ''} ${module.description ?? ''}`.toLowerCase().includes(term))
        .map(([id, module]) => {
          let compatible: string | null = null
          let reason: string | null = null
          try {
            compatible = resolveVersion(index, id).version
          } catch (cause) {
            reason = (cause as Error).message
          }
          const versions = Object.keys(module.versions).sort((a, b) => Bun.semver.order(b, a))
          const latest = compatible ? module.versions[compatible]! : module.versions[versions[0]!]!
          return {
            id,
            name: module.name,
            description: module.description,
            latest: compatible,
            versions,
            fellow: latest.fellow,
            signer: latest.signer,
            installed: project?.modules.find((entry) => entry.id === id)?.manifest?.version ?? null,
            locked: lock[id]?.version ?? null,
            incompatible: reason,
          }
        })
        .filter((entry) => context.flags.all || entry.latest)
      return {
        data: { registry: index.name, fellow: FELLOW_VERSION, modules: entries },
        text:
          entries
            .map((entry) => `${paint.bold(entry.id.padEnd(20))} ${(entry.latest ?? paint.red('incompatible')).padEnd(10)} ${entry.installed ? paint.green(`installed ${entry.installed}`) : ''}\n  ${entry.description ?? ''} ${paint.dim(`· fellow ${entry.fellow} · signer ${entry.signer}`)}`)
            .join('\n') || `No modules${term ? ` matching "${term}"` : ''} in ${index.name}.`,
      }
    },
  },
  {
    name: 'module:outdated',
    summary: 'Installed registry modules with newer compatible versions available.',
    usage: 'fellow module:outdated [--registry]',
    options: [registryOption],
    async run(context) {
      const lock = readLock(context.root)
      const results: { module: string; installed: string; available: string; registry: string }[] = []
      const diagnostics: Diagnostic[] = []
      for (const [id, entry] of Object.entries(lock)) {
        const registry = context.flags.registry ? resolveRegistry(context.root, String(context.flags.registry)) : (configuredRegistries(context.root).find((r) => r.name === entry.registry) ?? resolveRegistry(context.root, entry.registry))
        const index = await readIndex(registry)
        try {
          const best = resolveVersion(index, id)
          if (Bun.semver.order(best.version, entry.version) > 0) results.push({ module: id, installed: entry.version, available: best.version, registry: registry.name })
          if (index.modules[id]?.versions[entry.version]?.yanked) {
            diagnostics.push({ id: 'FW-REG-003', severity: 'warning', rule: 'registry-yanked', message: `${id}@${entry.version} was yanked: ${index.modules[id]!.versions[entry.version]!.yanked!.reason}`, suggestion: `Upgrade: \`fellow module:install ${id} --upgrade\`.` })
          }
        } catch (cause) {
          diagnostics.push({ id: 'FW-REG-003', severity: 'warning', rule: 'registry-yanked', message: (cause as Error).message })
        }
      }
      return { data: { outdated: results }, diagnostics, text: results.map((r) => `${r.module.padEnd(20)} ${r.installed} → ${paint.green(r.available)} ${paint.dim(r.registry)}`).join('\n') || 'All registry modules are up to date.' }
    },
  },
]

