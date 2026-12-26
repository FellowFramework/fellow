import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { BUN_MINIMUM, FELLOW_VERSION, type Diagnostic } from '@fellowframework/core'
import { FELLOW_MANIFEST } from '@fellowframework/core/manifest'
import { detectStackFromRoot, loadProject, readPackageJson } from '@fellowframework/core/project'
import { asksForGate, mergeHooks, renderAgentLayer } from './agent/layer'
import { MCP_CONFIG, MCP_CONFIG_FILE } from './agent/mcp-config'
import { listSkills } from './agent/skills'
import { TYPESCRIPT_RANGE, VUE_MAPPER, hasTypeApi } from './agent/types'
import { FELLOW_RANGE } from './generators'
import { whatIsOff, type Off } from './off'
import { executePlan, type PlannedFile } from './plan'
import { readLock } from './registry'
import { EXIT, paint, type Command, type CommandContext } from './runtime'

/**
 * What changed in each release that an application must know about when upgrading.
 * The same entries are rendered in `fellow docs upgrading`; keep them in sync.
 */
export const UPGRADE_NOTES: { version: string; changes: string[]; actions: string[] }[] = [
  {
    version: '1.0.0-beta.10',
    changes: [
      'An open real-time stream ends within a minute of the session, the key or the token it was opened with.',
      'An identity has one more field, `signIn`: a test that compares a whole one (`toEqual`) has it to expect.',
    ],
    actions: [],
  },
  {
    version: '1.0.0-beta.8',
    changes: [
      '`fellow check` says more, as warnings: mistakes that compile (ADR 0056). A check with `--strict` fails for them.',
      '`fellow build` refuses a route without `id` or `handler` and a page without `props`, which answered 500 to every call.',
      'Names such as `senha`, `segredo` and `chave_api` are hidden in logs, audit rows and what a tool gives to an AI agent.',
    ],
    actions: ['bun fellow check'],
  },
  {
    version: '1.0.0-beta.6',
    changes: [
      'The hooks of Claude Code run from any folder: `fellow upgrade` changes the lines Fellow wrote in .claude/settings.json and keeps yours (FW-AGENT-007).',
      'The hook asks a person before an agent runs a deploy, changes a secret or prints `.env`. In a session with nobody, those commands are refused.',
      'Optional: from the first `fellow approve auth.change` on, `fellow build` refuses code that gives more access than what a person approved (ADR 0054). Commit .fellow/access.json, and keep .fellow/ in the image.',
    ],
    actions: ['bun fellow upgrade'],
  },
  {
    version: '1.0.0-beta.1',
    changes: [
      'First beta: the public contract is frozen and what is new is marked preview (ADR 0049). `^1.0.0-alpha.0` ranges accept it.',
      'Nitro 3 stable: `fellow upgrade` raises `nitro` in package.json to the version Fellow is tested with.',
      '`fellow dev` answers only this computer. Another device types the code shown in the terminal, or is listed in `--allow`.',
    ],
    actions: ['bun fellow upgrade', 'bun install'],
  },
  {
    version: '1.0.0-alpha.8',
    changes: [
      'New applications have `.mcp.json`, declaring `fellow mcp` for MCP clients; `fellow upgrade` adds it to older ones.',
      '`fellow mcp` stops calls past `FELLOW_MCP_TIMEOUT_MS` or cancelled (FW-MCP-001), returns long results as JSON with a preview (`FELLOW_MCP_MAX_CHARS`), passes free text after `--` and returns the cause when the CLI fails.',
      '`fellow intel --module <id>` maps one module. After `--`, every CLI argument is positional.',
      'The documentation is also served by a public MCP server at https://fellow.run/mcp.',
    ],
    actions: ['bun fellow upgrade'],
  },
  {
    version: '1.0.0-alpha.5',
    changes: [
      'Route and page contracts and `useForm` accept any Standard Schema (Zod, ArkType, Valibot); Zod stays the default (ADR 0019).',
      'Zod schemas are compiled on the server on first use (`z.compile`): same results, faster. `FELLOW_ZOD_COMPILE=0` turns it off.',
      'A route whose output mismatches its contract reports the validation issues as the error cause instead of a ZodError.',
    ],
    actions: ['bun fellow upgrade'],
  },
  {
    version: '1.0.0-alpha.2',
    changes: [
      'First release on npm. The packages moved to the `@fellowframework` scope: `@fellowframework/core`, `@fellowframework/vue`, `@fellowframework/build` and `@fellowframework/cli`.',
    ],
    actions: ['Replace `@fellow/` with `@fellowframework/` in package.json and in every import', 'bun install', 'bun fellow upgrade'],
  },
  {
    version: '1.0.0-alpha.1',
    changes: [
      'First pre-release of Fellow 1.0.',
      'Modules and applications declare `fellow: ^1.0.0-alpha.0`, which accepts every later pre-release and the final 1.x.',
    ],
    actions: ['bun fellow upgrade', 'bun fellow migrate'],
  },
]

const caretBase = (range: string) => /^\^(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/.exec(range.trim())?.[1] ?? null
/** Lowest version a dependency range names: `^1.0.0-alpha.5`, `~1.0.0`, `>=1.0.0` or an exact `1.0.0`. Null otherwise. */
const rangeFloor = (range: string) => /^(?:\^|~|>=|=)?\s*v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/.exec(range.trim())?.[1] ?? null

interface UpgradeReport {
  framework: string
  from: string | null
  notes: typeof UPGRADE_NOTES
  plan: (PlannedFile & { reason: string })[]
  diagnostics: Diagnostic[]
  off: Off[]
}

/** Reads the project and works out what an upgrade to the installed Fellow version involves. */
async function analyze(context: CommandContext): Promise<UpgradeReport> {
  const plan: UpgradeReport['plan'] = []
  const diagnostics: Diagnostic[] = []
  const project = await loadProject(context.root)
  const lock = readLock(context.root)
  const seen: string[] = []

  for (const module of project.modules) {
    const range = module.manifest?.fellow
    if (!range || Bun.semver.satisfies(FELLOW_VERSION, range)) continue
    const base = caretBase(range)
    if (base) seen.push(base)
    if (lock[module.id]) {
      diagnostics.push({ id: 'FW-UPG-001', severity: 'error', rule: 'module-compatibility', module: module.id, file: module.manifestFile, message: `${module.id}@${module.manifest!.version} (from registry ${lock[module.id]!.registry}) requires Fellow ${range}.`, suggestion: `Install a compatible version from its publisher: \`fellow module:outdated\`, then \`fellow module:install ${module.id} --upgrade\`. Do not edit vendored modules.` })
      continue
    }
    const source = readFileSync(join(context.root, module.manifestFile), 'utf8')
    const pattern = new RegExp(`fellow:\\s*(['"])${range.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\1`)
    if (base && Bun.semver.order(base, FELLOW_VERSION) < 0 && pattern.test(source)) {
      plan.push({ path: module.manifestFile, content: source.replace(pattern, `fellow: '${FELLOW_RANGE}'`), intent: 'update', reason: `${module.id}: fellow ${range} → ${FELLOW_RANGE}` })
    } else {
      diagnostics.push({ id: 'FW-UPG-001', severity: 'error', rule: 'module-compatibility', module: module.id, file: module.manifestFile, message: `${module.id} requires Fellow ${range}, which ${FELLOW_VERSION} does not satisfy, and the range cannot be rewritten automatically.`, suggestion: 'Review the module against the upgrade notes, then set its `fellow` range by hand.' })
    }
  }

  const packageFile = join(context.root, 'package.json')
  if (existsSync(packageFile)) {
    const text = readFileSync(packageFile, 'utf8')
    const json = readPackageJson(context.root)
    let changed = text
    const raised = new Set<string>()
    for (const group of [json.dependencies ?? {}, json.devDependencies ?? {}]) {
      for (const [name, range] of Object.entries(group)) {
        if (!name.startsWith('@fellowframework/') || range.startsWith('workspace:') || Bun.semver.satisfies(FELLOW_VERSION, range)) continue
        // Only a range older than this CLI is rewritten. A newer one (the package was published after this CLI,
        // or the CLI is a release behind) would be lowered to FELLOW_RANGE, so it is left alone with a warning.
        const base = rangeFloor(range)
        if (!base || Bun.semver.order(base, FELLOW_VERSION) >= 0) {
          diagnostics.push({
            id: 'FW-UPG-003',
            severity: 'warning',
            rule: 'cli-behind-dependency',
            file: 'package.json',
            message: `${name} is "${range}", ${base ? 'newer than' : 'not comparable with'} this CLI (${FELLOW_VERSION}); left unchanged.`,
            suggestion: base
              ? 'Update @fellowframework/cli to the same version as the other packages (`bun install`), then run `bun fellow upgrade` again.'
              : `Set it by hand to a caret range such as "${FELLOW_RANGE}".`,
          })
          continue
        }
        seen.push(base)
        // Who wrote an exact version wants one: it goes to this version, and not to a range.
        const next = /^\d+\.\d+\.\d+(?:-[\w.]+)?$/.test(range) ? FELLOW_VERSION : FELLOW_RANGE
        raised.add(next)
        changed = changed.replace(`"${name}": "${range}"`, `"${name}": "${next}"`)
      }
    }
    // TypeScript 7.1 is the native compiler `fellow check` runs and `fellow inspect` asks: an older one is raised.
    const reasons = changed !== text ? [`@fellowframework/* dependencies → ${[...raised].join(', ')}`] : []
    for (const group of [json.dependencies ?? {}, json.devDependencies ?? {}]) {
      const range = group.typescript
      const floor = range ? rangeFloor(range) : null
      if (!range || !floor || hasTypeApi(floor)) continue
      changed = changed.replace(`"typescript": "${range}"`, `"typescript": "${TYPESCRIPT_RANGE}"`)
      reasons.push(`typescript ${range} → ${TYPESCRIPT_RANGE}`)
    }
    // Nitro is versioned by date and its Bun builder is experimental: the application pins the version Fellow is tested with.
    const nitro = FELLOW_MANIFEST.requirements.nitro
    for (const group of [json.dependencies ?? {}, json.devDependencies ?? {}]) {
      const range = group.nitro
      const floor = range ? rangeFloor(range) : null
      if (!range || !floor || Bun.semver.order(floor, nitro) >= 0) continue
      changed = changed.replace(`"nitro": "${range}"`, `"nitro": "${nitro}"`)
      reasons.push(`nitro ${range} → ${nitro}`)
    }
    const mapper = json.devDependencies?.[VUE_MAPPER.package]
    const mapperFloor = mapper ? rangeFloor(mapper) : null
    if (mapper && mapperFloor && Bun.semver.order(mapperFloor, VUE_MAPPER.version) < 0) {
      changed = changed.replace(`"${VUE_MAPPER.package}": "${mapper}"`, `"${VUE_MAPPER.package}": "${VUE_MAPPER.version}"`)
      reasons.push(`${VUE_MAPPER.package} ${mapper} → ${VUE_MAPPER.version}`)
    }
    // The minimum Bun of the application follows the framework's.
    const engine = json.engines?.bun
    const engineFloor = engine ? rangeFloor(engine) : null
    if (engine && engineFloor && Bun.semver.order(engineFloor, BUN_MINIMUM) < 0) {
      changed = changed.replace(`"bun": "${engine}"`, `"bun": ">=${BUN_MINIMUM}"`)
      reasons.push(`engines.bun ${engine} → >=${BUN_MINIMUM}`)
    }
    if (changed !== text) plan.push({ path: 'package.json', content: changed, intent: 'update', reason: reasons.join('; ') })
  }

  // Installed agent skills follow the framework version: stale skills teach outdated commands.
  for (const dir of ['.agents/skills', '.claude/skills']) {
    for (const skill of listSkills()) {
      const path = `${dir}/${skill.name}/SKILL.md`
      const target = join(context.root, path)
      if (!existsSync(target)) continue
      const current = readFileSync(skill.file, 'utf8')
      if (readFileSync(target, 'utf8') !== current) plan.push({ path, content: current, intent: 'update', reason: `skill ${skill.name} → ${FELLOW_VERSION}` })
    }
  }

  // Keep Fellow-managed .agents/ and .claude/ rules, subagents, and hooks in sync when already installed (never touching custom user files).
  if (existsSync(join(context.root, '.agents')) || existsSync(join(context.root, '.claude'))) {
    const { blueprint } = detectStackFromRoot(context.root, project)
    const layer = (gate: boolean) => renderAgentLayer(blueprint, { includeSkills: false, includeClaude: existsSync(join(context.root, '.claude')), gate })
    const gated = new Map(layer(true).map(({ path, content }) => [path, content]))
    for (const file of layer(false)) {
      const target = join(context.root, file.path)
      if (!existsSync(target)) continue
      const current = readFileSync(target, 'utf8')
      const content = file.path.endsWith('.json') ? mergeHooks(file.path, current, asksForGate(current) ? gated.get(file.path)! : file.content) : file.content
      if (content !== null && current !== content) plan.push({ path: file.path, content, intent: 'update', reason: `agent layer ${file.path} → ${FELLOW_VERSION}` })
    }
  }

  // `.gitignore` of `fellow new` before 1.0.0-beta.6 keeps the approvals and not the access they vouch for.
  const ignoreFile = join(context.root, '.gitignore')
  const ignored = existsSync(ignoreFile) ? readFileSync(ignoreFile, 'utf8') : ''
  if (/^!\.fellow\/approvals\.json$/m.test(ignored) && !ignored.includes('.fellow/access.json')) {
    plan.push({ path: '.gitignore', content: ignored.replace(/^!\.fellow\/approvals\.json$/m, '$&\n!.fellow/access.json'), intent: 'update', reason: 'git keeps .fellow/access.json, which `fellow approve` writes' })
  }

  // Keep .fellow/stack.json's recorded framework version aligned with the installed Fellow version.
  const stackFile = join(context.root, '.fellow', 'stack.json')
  if (existsSync(stackFile)) {
    try {
      const rawStack = readFileSync(stackFile, 'utf8')
      const parsed = JSON.parse(rawStack) as Record<string, unknown>
      if (typeof parsed.fellow === 'string' && parsed.fellow !== FELLOW_VERSION) {
        const updated = `${JSON.stringify({ ...parsed, fellow: FELLOW_VERSION }, null, 2)}\n`
        plan.push({ path: '.fellow/stack.json', content: updated, intent: 'update', reason: `.fellow/stack.json: fellow ${parsed.fellow} → ${FELLOW_VERSION}` })
        if (seen.length === 0 && Bun.semver.order(parsed.fellow, FELLOW_VERSION) < 0) seen.push(parsed.fellow)
      }
    } catch {
      // Malformed stack.json is reported by `fellow doctor` / `fellow stack`; leave it untouched here.
    }
  }

  // Applications created before 1.0.0-alpha.8 have no MCP client configuration; an existing one is the owner's.
  if (!existsSync(join(context.root, MCP_CONFIG_FILE))) plan.push({ path: MCP_CONFIG_FILE, content: MCP_CONFIG, intent: 'create', reason: 'declare the fellow MCP server for MCP clients' })

  const from = seen.sort(Bun.semver.order)[0] ?? null
  const notes = UPGRADE_NOTES.filter((entry) => (from ? Bun.semver.order(entry.version, from) > 0 : false) && Bun.semver.order(entry.version, FELLOW_VERSION) <= 0)
  return { framework: FELLOW_VERSION, from, notes, plan, diagnostics, off: await whatIsOff(project) }
}

function renderNotes(notes: typeof UPGRADE_NOTES): string[] {
  return notes.flatMap((note) => [`${paint.bold(note.version)}`, ...note.changes.map((change) => `  - ${change}`), ...note.actions.map((action) => `  ${paint.cyan('→')} ${action}`)])
}

/** What is there and is not on, which an upgrade never changes by itself. */
const renderOff = (off: Off[]): string[] =>
  off.length === 0 ? [] : ['', paint.bold('A new project has these on, and this one does not'), ...off.flatMap(({ what, how }) => [`  - ${what}`, `    ${paint.cyan('→')} ${how}`])]

export const upgradeCommands: Command[] = [
  {
    name: 'upgrade:check',
    summary: 'Check compatibility with the installed Fellow version: module ranges, @fellowframework/* dependencies, agent skills; lists the release notes to read, and the checks and locks of a new project that this one has off.',
    usage: 'fellow upgrade:check',
    async run(context) {
      const report = await analyze(context)
      const blocked = report.diagnostics.some((d) => d.severity === 'error')
      const pending = report.plan.length > 0
      return {
        exitCode: blocked || pending ? EXIT.FAILED : EXIT.OK,
        data: { framework: report.framework, from: report.from, notes: report.notes, off: report.off, codemods: report.plan.map(({ path, reason }) => ({ path, reason })) },
        diagnostics: [
          ...report.diagnostics,
          ...(pending ? [{ id: 'FW-UPG-002', severity: 'warning' as const, rule: 'upgrade-pending', message: `${report.plan.length} file(s) can be upgraded automatically.`, suggestion: 'Run `fellow upgrade --dry-run`, review, then `fellow upgrade`.' }] : []),
        ],
        text: [
          `Fellow ${report.framework}${report.from ? ` · project written for ${report.from}` : ''}`,
          ...(report.plan.length ? ['', paint.bold('Automatic changes'), ...report.plan.map((step) => `  ${step.path} ${paint.dim(step.reason)}`)] : []),
          ...(report.notes.length ? ['', paint.bold('Release notes'), ...renderNotes(report.notes)] : []),
          ...renderOff(report.off),
          ...(!blocked && !pending ? ['', paint.green('The project is compatible with this Fellow version.')] : []),
        ].join('\n'),
      }
    },
  },
  {
    name: 'upgrade',
    summary: 'Apply the automatic upgrade changes (module `fellow` ranges, `@fellowframework/*` dependencies, installed skills), then print the release notes and what a new project has on and this one does not.',
    usage: 'fellow upgrade [--dry-run]',
    options: [{ name: 'dry-run', type: 'boolean', description: 'Show the plan without writing files.' }],
    mutates: true,
    async run(context) {
      const report = await analyze(context)
      const result = executePlan(context, report.plan.map(({ reason, ...file }) => file), report.diagnostics)
      const blocked = report.diagnostics.some((d) => d.severity === 'error')
      return {
        ...result,
        exitCode: blocked ? EXIT.FAILED : result.exitCode,
        data: { ...(result.data as object), notes: report.notes, off: report.off, from: report.from, framework: report.framework },
        text: [
          report.plan.length ? result.text : 'Nothing to change automatically.',
          ...(report.notes.length ? ['', paint.bold('Release notes'), ...renderNotes(report.notes)] : []),
          ...renderOff(report.off),
          '',
          'Next: bun install, bun fellow migrate, bun fellow check --tests',
        ].join('\n'),
      }
    },
  },
]
