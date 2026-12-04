import { quickstartCommands, type FrameworkManifest } from '@fellowframework/core/manifest'

// Pure template expansion for `{{placeholder}}` markers backed by the installed @fellowframework/core manifest.
// Zero Node/Bun imports: safe in virtual:fellow across server and browser builds.

const escapeHtml = (text: string) =>
  text.replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]!)

const joinProse = (items: readonly string[]): string => {
  if (items.length <= 1) return items[0] ?? ''
  return `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`
}

const lowerFirst = (text: string) => (text && /^[A-Z](?:[a-z]|\s)/.test(text) ? text[0]!.toLowerCase() + text.slice(1) : text)

/** Default `{{key}}` placeholder values derived from a Fellow Framework manifest. */
export function manifestPlaceholders(manifest: FrameworkManifest): Record<string, string> {
  const qs = quickstartCommands(manifest)
  const shortQs = [
    qs.commands[0]!,
    `cd ${manifest.quickstart.defaultName} && bun install && cp .env.example .env`,
    'bun fellow migrate && bun fellow dev',
  ]
  const homeQs = [
    qs.commands[0]!,
    `cd ${manifest.quickstart.defaultName} && bun install && cp .env.example .env`,
    'bun fellow skills:install',
    'bun fellow doctor && bun fellow migrate',
    'bun fellow dev',
  ]
  const exitRows = manifest.exitCodes.map((entry) => `| ${entry.code} | ${entry.summary} |`).join('\n')
  const exitInline = manifest.exitCodes.map((entry) => `\`${entry.code}\` ${entry.summary.split(/[:,]/)[0]!.toLowerCase()}`).join(', ')
  const exitHtml = manifest.exitCodes.map((entry) => `<div><dt class="mono">${entry.code}</dt><dd>${escapeHtml(entry.summary)}</dd></div>`).join('\n        ')
  const packages = joinProse(manifest.packages.map((entry) => `\`${entry.name}\``))
  const templates = joinProse(manifest.templates.map((entry) => `\`${entry.name}\``))
  const templatesHtml = joinProse(manifest.templates.map((entry) => `<span class="mono">${escapeHtml(entry.name)}</span>`))
  const mcpTools = manifest.mcp.tools.map((name) => `\`${name}\``).join(', ')
  const mcpToolsHtml = manifest.mcp.tools.map((name) => `<li>${escapeHtml(name)}</li>`).join('')
  const notYet = joinProse(manifest.notYet.map((item, index) => (index === 0 ? item : lowerFirst(item))))
  const notYetLower = joinProse(manifest.notYet.map((item) => lowerFirst(item)))
  const notYetHtml = manifest.notYet.map((item) => `<li>${escapeHtml(item)}</li>`).join('\n          ')
  const approvals = manifest.approvals.actions.map((action) => `\`${action}\``).join(', ')

  return {
    version: manifest.version,
    stage: manifest.stage,
    stageSummary: manifest.stageSummary,
    license: manifest.license,
    repository: manifest.repository,
    homepage: manifest.homepage,
    packages,
    packageCount: String(manifest.packages.length),
    requirements: manifest.requirements.list.join(', '),
    bunVersion: manifest.requirements.bun,
    bunMinVersion: manifest.requirements.bun.replace(/^>=\s*/, ''),
    postgresVersion: manifest.requirements.postgresql,
    nitroVersion: manifest.requirements.nitro,
    exitCodes: `| Code | Meaning |\n|---|---|\n${exitRows}`,
    exitCodesInline: exitInline,
    exitCodesHtml: exitHtml,
    mcpToolCount: String(manifest.mcp.tools.length),
    mcpTools,
    mcpToolsHtml,
    mcpNeverExposed: joinProse(manifest.mcp.neverExposed),
    mcpNeverExposedDots: manifest.mcp.neverExposed.join(' · '),
    mcpLogFile: manifest.mcp.logFile,
    validatorRuleCount: String(manifest.validator.rules),
    templates,
    templatesHtml,
    approvals,
    notYet,
    notYetLower,
    notYetHtml,
    quickstart: qs.commands.join('\n'),
    quickstartShort: shortQs.join('\n'),
    quickstartHtml: homeQs.map((line) => `<span class="t-dim">$</span> ${escapeHtml(line)}`).join('\n'),
  }
}

/** Replaces known `{{key}}` markers using the manifest placeholders and any caller-supplied `extra` values. */
export function fillTemplate(template: string, manifest: FrameworkManifest, extra?: Record<string, string>): string {
  const vars = extra ? { ...manifestPlaceholders(manifest), ...extra } : manifestPlaceholders(manifest)
  return template.replace(/\{\{([a-zA-Z0-9_]+)\}\}/g, (whole, key: string) => (Object.hasOwn(vars, key) ? vars[key]! : whole))
}
