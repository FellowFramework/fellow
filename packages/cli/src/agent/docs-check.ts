import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import type { Diagnostic } from '@fellowframework/core'
import type { Command } from '../runtime'
import { DOCS_DIR } from './search'
import { SKILLS_DIR } from './skills'

const GLOBAL_OPTIONS = new Set(['json', 'cwd', 'help', 'version'])

/** Exported names of a package entry point (values and types), read from its source. */
function exportedNames(specifier: string): Set<string> {
  const names = new Set<string>()
  let file: string
  try {
    file = Bun.resolveSync(specifier, import.meta.dir)
  } catch {
    return names
  }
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

function markdownFiles(dir: string): string[] {
  if (!existsSync(dir)) return []
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) return name === 'node_modules' ? [] : markdownFiles(path)
    return name.endsWith('.md') ? [path] : []
  })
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
 */
export function checkDocs(root: string, commands: Command[], scope: 'framework' | 'project' | 'all' = 'all'): { files: number; diagnostics: Diagnostic[] } {
  const byName = new Map(commands.map((command) => [command.name, command]))
  const ids = knownDiagnosticIds()
  const exportsOf = new Map<string, Set<string>>()
  const diagnostics: Diagnostic[] = []
  const files: { path: string; display: string; project: boolean }[] = []
  if (scope !== 'project') {
    for (const path of markdownFiles(DOCS_DIR)) files.push({ path, display: `@fellowframework/core/docs/${relative(DOCS_DIR, path)}`, project: false })
    for (const path of markdownFiles(SKILLS_DIR)) files.push({ path, display: `@fellowframework/cli/skills/${relative(SKILLS_DIR, path)}`, project: false })
  }
  if (scope !== 'framework') {
    for (const path of [join(root, 'AGENTS.md'), join(root, 'README.md'), ...markdownFiles(join(root, 'docs'))]) if (existsSync(path)) files.push({ path, display: relative(root, path), project: true })
  }
  for (const file of files) {
    const lines = readFileSync(file.path, 'utf8').split('\n')
    let inCode = false
    lines.forEach((text, index) => {
      if (text.trim().startsWith('```')) inCode = !inCode
      const at = { file: file.display, line: index + 1 }
      for (const match of text.matchAll(/\bfellow ([a-z]+(?::[a-z-]+)?)((?:\s+[^`|]*)?)/g)) {
        const name = match[1]!
        if (['framework', 'docs/', 'run', 'is', 'are', 'and'].includes(name) || /^[A-Z]/.test(name)) continue
        if (name === 'help' || name === 'version') continue
        if (text[(match.index ?? 0) + 7 + name.length] === ':') continue // families such as `fellow make:*`
        const command = byName.get(name)
        if (!command) {
          if (inCode || text.includes('`')) diagnostics.push({ ...at, id: 'FW-DOCS-001', severity: 'error', rule: 'docs-commands-exist', message: `Documentation mentions \`fellow ${name}\`, which does not exist.`, suggestion: 'Update the documentation or the command name.' })
          continue
        }
        const allowed = new Set([...(command.options ?? []).map((option) => option.name), ...GLOBAL_OPTIONS])
        const rest = match[2] ?? ''
        if (['test', 'dev', 'build'].includes(name)) continue
        for (const option of rest.matchAll(/(?:^|[\s\[])--([a-z][a-z-]*)/g)) {
          if (!allowed.has(option[1]!)) diagnostics.push({ ...at, id: 'FW-DOCS-002', severity: 'error', rule: 'docs-options-exist', message: `\`fellow ${name}\` has no option --${option[1]}.`, suggestion: `Options: ${[...allowed].map((value) => `--${value}`).join(', ')}.` })
        }
      }
      for (const match of text.matchAll(/\b(FW-[A-Z]+-\d{3})\b/g)) {
        if (!ids.has(match[1]!) && !file.display.endsWith('diagnostics.md')) diagnostics.push({ ...at, id: 'FW-DOCS-003', severity: 'error', rule: 'docs-diagnostics-exist', message: `Diagnostic ${match[1]} is not in the diagnostics reference.`, suggestion: 'Fix the id or add it to packages/core/docs/diagnostics.md.' })
      }
      if (inCode) {
        const imported = /import\s+(?:type\s+)?\{([^}]+)\}\s+from\s+['"](@fellowframework\/[a-z/]+)['"]/.exec(text)
        if (imported) {
          const specifier = imported[2]!
          if (!exportsOf.has(specifier)) exportsOf.set(specifier, exportedNames(specifier))
          const available = exportsOf.get(specifier)!
          for (const entry of imported[1]!.split(',')) {
            const name = entry.trim().replace(/^type\s+/, '').split(/\s+as\s+/)[0]!.trim()
            if (name && available.size > 0 && !available.has(name)) diagnostics.push({ ...at, id: 'FW-DOCS-004', severity: 'error', rule: 'docs-imports-exist', message: `\`${specifier}\` does not export "${name}".`, suggestion: 'Update the example to the current API.' })
          }
        }
      }
      if (file.project) {
        for (const match of text.matchAll(/`((?:modules|src)\/[\w./-]+\.(?:ts|vue|sql|md))`/g)) {
          if (!existsSync(join(root, match[1]!))) diagnostics.push({ ...at, id: 'FW-DOCS-005', severity: 'warning', rule: 'docs-paths-exist', message: `Documentation references \`${match[1]}\`, which does not exist.`, suggestion: 'Update or remove the reference.' })
        }
      }
    })
  }
  return { files: files.length, diagnostics }
}
