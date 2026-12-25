import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import type { Diagnostic } from '@fellowframework/core'
import type { Command } from '../runtime'
import { DOCS_DIR } from './search'
import { SKILLS_DIR } from './skills'

const GLOBAL_OPTIONS = new Set(['json', 'pretty', 'cwd', 'help', 'version'])

/** Exported names of a package entry point (values and types), read from its source. */
function exportedNames(specifier: string, root?: string): Set<string> {
  const names = new Set<string>()
  let file: string | undefined
  for (const from of [import.meta.dir, root].filter((dir): dir is string => Boolean(dir))) {
    try {
      file = Bun.resolveSync(specifier, from)
      break
    } catch {
      // Try next resolution base.
    }
  }
  if (!file) return names
  const visit = (path: string, seen = new Set<string>()) => {
    if (seen.has(path) || !existsSync(path)) return
    seen.add(path)
    const code = readFileSync(path, 'utf8')
    for (const match of code.matchAll(/export\s+(?:type\s+)?\{([^}]*)\}(?:\s+from\s+['"]([^'"]+)['"])?/g)) {
      for (const entry of match[1]!.split(',')) {
        const name = entry.trim().replace(/^type\s+/, '').split(/\s+as\s+/).pop()!.trim()
        if (name) names.add(name)
      }
    }
    for (const match of code.matchAll(/export\s+(?:declare\s+)?(?:async\s+)?(?:function\*?|const|let|class|interface|type|enum)\s+([A-Za-z_$][\w$]*)/g)) names.add(match[1]!)
    for (const match of code.matchAll(/export\s+\*\s+from\s+['"](\.[^'"]+)['"]/g)) {
      const target = join(dirname(path), match[1]!)
      visit([`${target}.ts`, join(target, 'index.ts'), target].find(existsSync) ?? '', seen)
    }
  }
  visit(file)
  return names
}

const DOC_EXTENSIONS = ['.md', '.txt', '.html', '.htm']

function docFiles(dir: string, extensions: string[] = ['.md']): string[] {
  if (!existsSync(dir)) return []
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) return name === 'node_modules' || name.startsWith('.') ? [] : docFiles(path, extensions)
    return extensions.some((ext) => name.endsWith(ext)) ? [path] : []
  })
}

function decodeHtml(text: string): string {
  return text
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
}

function stripTags(html: string): string {
  return decodeHtml(html.replace(/<\/?(?:span|mark|em|strong|b|i|a)\b[^>]*>/gi, '').replace(/<[^>]+>/g, ' '))
}

/** Extracts command/code snippets from an HTML line, or returns the whole line when inside `<pre>`. */
function htmlCodeSegments(line: string, inPre: boolean): string[] {
  if (inPre) return [stripTags(line)]
  const segments: string[] = []
  const withoutPre = line.replace(/<pre\b[^>]*>([\s\S]*?)(?:<\/pre>|$)/gi, (_, inner: string) => {
    const plain = stripTags(inner).trim()
    if (plain) segments.push(plain)
    return ' '
  })
  for (const match of withoutPre.matchAll(/<code\b[^>]*>([\s\S]*?)<\/code>|<span\b[^>]*\bclass="[^"]*\bmono\b[^"]*"[^>]*>([\s\S]*?)<\/span>/gi)) {
    const inner = match[1] ?? match[2] ?? ''
    const plain = stripTags(inner).trim()
    if (plain) segments.push(plain)
  }
  return segments
}

/** The pieces of a Markdown line between backticks, and the line without them. */
function inlineCode(line: string): [code: string[], prose: string] {
  const code: string[] = []
  const prose = line.replace(/(`+)(.+?)\1/g, (_, _ticks, inner: string) => (code.push(inner), '``'))
  return [code, prose]
}

export function knownDiagnosticIds(): Set<string> {
  const table = existsSync(join(DOCS_DIR, 'diagnostics.md')) ? readFileSync(join(DOCS_DIR, 'diagnostics.md'), 'utf8') : ''
  const ids = new Set<string>()
  for (const match of table.matchAll(/^\| (FW-[A-Z]+-\d{3})(?:\.\.(\d{3}))? \|/gm)) {
    ids.add(match[1]!)
    if (match[2]) {
      const prefix = match[1]!.slice(0, -3)
      for (let n = Number(match[1]!.slice(-3)); n <= Number(match[2]); n++) ids.add(`${prefix}${String(n).padStart(3, '0')}`)
    }
  }
  return ids
}

/**
 * Detects documentation that drifted from the code: commands and options that do not exist,
 * diagnostic ids missing from the reference, imports of names the packages do not export, and
 * (for project docs) paths that no longer exist.
 * When `paths` are given, checks those files or directories (Markdown, plain text and HTML).
 */
export function checkDocs(root: string, commands: Command[], scope: 'framework' | 'project' | 'all' = 'all', paths: string[] = []): { files: number; diagnostics: Diagnostic[] } {
  const byName = new Map(commands.map((command) => [command.name, command]))
  const ids = knownDiagnosticIds()
  const exportsOf = new Map<string, Set<string>>()
  const diagnostics: Diagnostic[] = []
  const files: { path: string; display: string; project: boolean }[] = []
  const hasModules = existsSync(join(root, 'modules'))
  if (paths.length > 0) {
    for (const entry of paths) {
      const target = entry.startsWith('/') ? entry : join(root, entry)
      if (!existsSync(target)) continue
      if (statSync(target).isDirectory()) {
        for (const path of docFiles(target, DOC_EXTENSIONS)) files.push({ path, display: relative(root, path), project: hasModules })
      } else {
        files.push({ path: target, display: relative(root, target) || entry, project: hasModules })
      }
    }
  } else {
    if (scope !== 'project') {
      for (const path of docFiles(DOCS_DIR)) files.push({ path, display: `@fellowframework/core/docs/${relative(DOCS_DIR, path)}`, project: false })
      for (const path of docFiles(SKILLS_DIR)) files.push({ path, display: `@fellowframework/cli/skills/${relative(SKILLS_DIR, path)}`, project: false })
    }
    if (scope !== 'framework') {
      const rootDocs = ['AGENTS.md', 'CLAUDE.md', 'GEMINI.md', 'QWEN.md', 'README.md'].map((name) => join(root, name))
      const agentDocs = [
        ...docFiles(join(root, '.agents', 'rules')),
        ...docFiles(join(root, '.agents', 'skills')),
        ...docFiles(join(root, '.agents', 'agents')),
        ...docFiles(join(root, '.claude', 'rules')),
        ...docFiles(join(root, '.claude', 'skills')),
        ...docFiles(join(root, '.claude', 'agents')),
      ]
      for (const path of [...rootDocs, ...docFiles(join(root, 'docs')), ...agentDocs]) {
        if (existsSync(path)) files.push({ path, display: relative(root, path), project: hasModules })
      }
    }
  }

  const checkCommands = (segment: string, at: { file: string; line: number }, strict: boolean) => {
    for (const match of segment.matchAll(/\bfellow ([a-z]+(?::[a-z-]+)?)((?:\s+(?:(?!&&|\bfellow\b)[^`|;·)])*)?)/g)) {
      const name = match[1]!
      if (['framework', 'docs/', 'run', 'is', 'are', 'and'].includes(name) || /^[A-Z]/.test(name)) continue
      if (name === 'help' || name === 'version') continue
      if (segment[(match.index ?? 0) + 7 + name.length] === ':') continue // families such as `fellow make:*`
      const command = byName.get(name)
      if (!command) {
        if (strict) diagnostics.push({ ...at, id: 'FW-DOCS-001', severity: 'error', rule: 'docs-commands-exist', message: `Documentation mentions \`fellow ${name}\`, which does not exist.`, suggestion: 'Update the documentation or the command name.' })
        continue
      }
      const allowed = new Set([...(command.options ?? []).map((option) => option.name), ...GLOBAL_OPTIONS])
      // What is between quotes belongs to another command: `fellow approve entitlement.change "entitlement:grant k --tenant t"`.
      const rest = (match[2] ?? '').replace(/"[^"]*"|'[^']*'/g, '""')
      if (['test', 'dev', 'build'].includes(name)) continue
      for (const option of rest.matchAll(/(?:^|[\s\[])--([a-z][a-z-]*)/g)) {
        if (!allowed.has(option[1]!)) diagnostics.push({ ...at, id: 'FW-DOCS-002', severity: 'error', rule: 'docs-options-exist', message: `\`fellow ${name}\` has no option --${option[1]}.`, suggestion: `Options: ${[...allowed].map((value) => `--${value}`).join(', ')}.` })
      }
    }
  }

  const checkImport = (segment: string, at: { file: string; line: number }) => {
    const imported = /import\s+(?:type\s+)?\{([^}]+)\}\s+from\s+['"](@fellowframework\/[a-z/]+)['"]/.exec(segment)
    if (!imported) return
    const specifier = imported[2]!
    if (!exportsOf.has(specifier)) exportsOf.set(specifier, exportedNames(specifier, root))
    const available = exportsOf.get(specifier)!
    for (const entry of imported[1]!.split(',')) {
      const name = entry.trim().replace(/^type\s+/, '').split(/\s+as\s+/)[0]!.trim()
      if (name && available.size > 0 && !available.has(name)) diagnostics.push({ ...at, id: 'FW-DOCS-004', severity: 'error', rule: 'docs-imports-exist', message: `\`${specifier}\` does not export "${name}".`, suggestion: 'Update the example to the current API.' })
    }
  }

  for (const file of files) {
    const lines = readFileSync(file.path, 'utf8').split('\n')
    const isHtml = file.path.endsWith('.html') || file.path.endsWith('.htm')
    let inCode = false
    let inPre = false
    let inIgnored = false
    lines.forEach((text, index) => {
      const at = { file: file.display, line: index + 1 }
      if (isHtml) {
        if (inIgnored) {
          if (/<\/(script|style)>/i.test(text)) inIgnored = false
          return
        }
        if (/<(script|style)\b/i.test(text) && !/<\/(script|style)>/i.test(text)) {
          inIgnored = true
          return
        }
        const cleaned = text.replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, '')
        const openedPre = /<pre\b/i.test(cleaned)
        const closedPre = /<\/pre>/i.test(cleaned)
        const lineInPre = inPre || openedPre
        const plain = stripTags(cleaned)
        for (const match of plain.matchAll(/\b(FW-[A-Z]+-\d{3})\b/g)) {
          if (!ids.has(match[1]!)) diagnostics.push({ ...at, id: 'FW-DOCS-003', severity: 'error', rule: 'docs-diagnostics-exist', message: `Diagnostic ${match[1]} is not in the diagnostics reference.`, suggestion: 'Fix the id or add it to packages/core/docs/diagnostics.md.' })
        }
        for (const segment of htmlCodeSegments(cleaned, inPre)) {
          checkCommands(segment, at, true)
          if (lineInPre) checkImport(segment, at)
        }
        if (openedPre && !closedPre) inPre = true
        else if (closedPre) inPre = false
        return
      }
      if (text.trim().startsWith('```')) inCode = !inCode
      if (inCode) checkCommands(text, at, true)
      else {
        // Only what is written as code names a command: "o que o Fellow faz, e a `rota`" does not.
        const [code, prose] = inlineCode(text)
        for (const segment of code) checkCommands(segment, at, true)
        checkCommands(prose, at, false)
      }
      for (const match of text.matchAll(/\b(FW-[A-Z]+-\d{3})\b/g)) {
        if (!ids.has(match[1]!) && !file.display.endsWith('diagnostics.md')) diagnostics.push({ ...at, id: 'FW-DOCS-003', severity: 'error', rule: 'docs-diagnostics-exist', message: `Diagnostic ${match[1]} is not in the diagnostics reference.`, suggestion: 'Fix the id or add it to packages/core/docs/diagnostics.md.' })
      }
      if (inCode) checkImport(text, at)
      if (file.project) {
        for (const match of text.matchAll(/`((?:modules|src)\/[\w./-]+\.(?:ts|tsx|vue|sql|md))`/g)) {
          if (!existsSync(join(root, match[1]!))) diagnostics.push({ ...at, id: 'FW-DOCS-005', severity: 'warning', rule: 'docs-paths-exist', message: `Documentation references \`${match[1]}\`, which does not exist.`, suggestion: 'Update or remove the reference.' })
        }
      }
    })
  }
  return { files: files.length, diagnostics }
}
