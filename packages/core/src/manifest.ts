import raw from '../manifest.json' with { type: 'json' }
import { FELLOW_VERSION } from './version'

/** One published package under `@fellowframework/*`. */
export interface FrameworkPackage {
  name: string
  description: string
}

/** One stable CLI exit code (`fellow docs cli`). */
export interface ExitCodeInfo {
  code: number
  name: string
  /** Short description for tables and summaries. */
  summary: string
  /** Actionable explanation for agents and CLI tools. */
  detail: string
}

/** One template accepted by `fellow new --template`. */
export interface FrameworkTemplate {
  name: 'web' | 'saas' | 'astro' | 'api' | 'module'
  description: string
}

/**
 * Machine-readable facts about this Fellow Framework release: version, packages, requirements, exit codes,
 * templates, quickstart commands, MCP tools, Architecture Validator rule count, approval actions and what is
 * not built yet. Sites, tools and agents read it so those facts never drift from the installed release.
 */
export interface FrameworkManifest {
  version: string
  stage: 'alpha' | 'beta' | 'rc' | 'stable'
  stageSummary: string
  /** Target date for the Fellow Framework 1.0.0 Stable release (`YYYY-MM-DD`). */
  stableReleaseDate?: string
  onNpm: boolean
  license: string
  repository: string
  homepage: string
  packages: FrameworkPackage[]
  requirements: {
    bun: string
    postgresql: string
    nitro: string
    list: string[]
  }
  exitCodes: ExitCodeInfo[]
  templates: FrameworkTemplate[]
  quickstart: {
    defaultTemplate: 'web' | 'saas' | 'astro' | 'api' | 'module'
    defaultName: string
    /** Command template with `{name}` and `{template}` placeholders. */
    create: string
    /** Commands that follow, in order, up to the running application of the default template. `{name}` is its name. */
    steps: string[]
    /** The same for the templates whose steps are others, by template or by `template:frontend`. */
    stepsOf?: Record<string, string[]>
  }
  mcp: {
    /** Tool names offered by `fellow mcp` (stdio). */
    tools: string[]
    /** Operations never exposed over MCP. */
    neverExposed: string[]
    /** Project-relative JSONL log path. */
    logFile: string
  }
  validator: {
    /** Number of static architecture and code-shape rules (`FW-*`) checked by `fellow check`. */
    rules: number
  }
  approvals: {
    actions: string[]
  }
  notYet: string[]
}

/** Facts about this installed Fellow Framework release. Pure data: safe to import in Bun, browsers and Workers. */
export const FELLOW_MANIFEST: FrameworkManifest = {
  version: FELLOW_VERSION,
  ...(raw as Omit<FrameworkManifest, 'version'>),
}

const PAGE_TEMPLATES = new Set(['web', 'saas', 'module'])
const FRONTENDS = new Set(['vue', 'react'])

/**
 * The shell commands that create a new Fellow application and start it, in order. They run as they are, on a computer
 * with Bun and, for the templates with a database, Docker or a PostgreSQL of its own.
 */
export function quickstartCommands(
  manifest: Pick<FrameworkManifest, 'quickstart' | 'templates'>,
  template?: unknown,
  name?: unknown,
  frontend?: unknown,
): { template: string; frontend?: 'vue' | 'react'; commands: string[] } {
  const safeName = typeof name === 'string' && /^[a-z][a-z0-9-]*$/.test(name) ? name : manifest.quickstart.defaultName
  const names = manifest.templates.map((entry) => entry.name)
  let rawTemplate = template
  let resolvedFrontend: 'vue' | 'react' | undefined =
    typeof frontend === 'string' && FRONTENDS.has(frontend) ? (frontend as 'vue' | 'react') : undefined
  // Shorthand aliases kept for backwards compatibility: `react` / `vue` map to `web` + `--frontend`.
  if (rawTemplate === 'react' || rawTemplate === 'vue') {
    resolvedFrontend ??= rawTemplate
    rawTemplate = 'web'
  }
  const chosen = typeof rawTemplate === 'string' && names.includes(rawTemplate as FrameworkTemplate['name']) ? rawTemplate : manifest.quickstart.defaultTemplate
  const effectiveFrontend = PAGE_TEMPLATES.has(chosen) ? resolvedFrontend : undefined
  const createCmd =
    manifest.quickstart.create.replaceAll('{name}', safeName).replaceAll('{template}', chosen) +
    (effectiveFrontend ? ` --frontend ${effectiveFrontend}` : '')
  const { steps, stepsOf = {} } = manifest.quickstart
  return {
    template: chosen,
    ...(effectiveFrontend ? { frontend: effectiveFrontend } : {}),
    commands: [createCmd, ...(stepsOf[`${chosen}:${effectiveFrontend}`] ?? stepsOf[chosen] ?? steps).map((step) => step.replaceAll('{name}', safeName))],
  }
}

/** Explains a Fellow CLI exit code using the manifest, or lists the defined codes when unknown. */
export function explainExitCode(manifest: Pick<FrameworkManifest, 'exitCodes'>, code: unknown): string {
  const known = typeof code === 'number' ? manifest.exitCodes.find((entry) => entry.code === code) : undefined
  if (known) return `Exit ${known.code}: ${known.detail}`
  return `Fellow does not define exit code ${String(code)}. Defined codes: ${manifest.exitCodes.map((entry) => entry.code).join(', ')}.`
}
