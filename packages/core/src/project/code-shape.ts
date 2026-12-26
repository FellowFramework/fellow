import { dirname, join, normalize } from 'node:path'
import type { Diagnostic } from '../diagnostics'
import type { DiscoveredModule, SourceFile } from './discovery'

/**
 * Agent-first code shape rules (`fellow docs principles`). They keep behaviour local and explicit so an agent
 * reads few files to understand one feature: no oversized files, no decorators or dependency-injection
 * containers, no barrels or pass-through wrappers inside a module, and every service reachable from a test.
 */

/** Lines above which a module file is reported (FW-CODE-001). Generated code is not module source. */
export const MAX_FILE_LINES = 400

/** Packages that hide where an implementation comes from (FW-CODE-003). */
export const DI_CONTAINERS = ['inversify', 'tsyringe', 'typedi', 'awilix', 'injection-js', '@nestjs/common', '@nestjs/core', 'reflect-metadata']

const lineAt = (code: string, index: number) => code.slice(0, index).split('\n').length

/** Strips comments so rules do not match documentation examples. Keeps line breaks for line numbers. */
export function withoutComments(code: string): string {
  return code
    .replace(/\/\*[\s\S]*?\*\//g, (block) => block.replace(/[^\n]/g, ' '))
    .replace(/(^|[^:'"`])\/\/.*$/gm, (_, before: string) => before)
}

/** The code alone, for a rule that looks for a call: a comment and a text that show it are not one. Keeps line breaks. */
export function withoutTexts(code: string): string {
  return withoutComments(code).replace(/(['"])(?:\\.|(?!\1)[^\\\n])*\1|`(?:\\[\s\S]|[^\\`])*`/g, (text) => text[0] + text.slice(1, -1).replace(/[^\n]/g, ' ') + text[0])
}

const isBarrel = (code: string) => {
  const statements = withoutComments(code)
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
  return statements.length > 0 && statements.every((line) => /^export\s+(\*|\{[^}]*\}|type\s+\{[^}]*\})(\s+as\s+\w+)?\s+from\s+['"][^'"]+['"];?$/.test(line))
}

const parameterNames = (list: string) =>
  list
    .split(',')
    .map((part) => part.trim().replace(/^\.\.\./, '').split(/[:=?]/)[0]!.trim())
    .filter(Boolean)

/** `export function x(a, b) { return y(a, b) }`: a hop that adds nothing (FW-CODE-005). */
function passThroughs(code: string): { name: string; target: string; index: number }[] {
  const found: { name: string; target: string; index: number }[] = []
  const pattern = /export\s+(?:async\s+)?function\s+(\w+)\s*(?:<[^>]*>)?\(([^)]*)\)[^{]*\{\s*return\s+(?:await\s+)?([\w.]+)\(([^)]*)\)\s*;?\s*\}/g
  for (const match of withoutComments(code).matchAll(pattern)) {
    const [, name, params, target, args] = match
    const expected = parameterNames(params!)
    const passed = args!.split(',').map((arg) => arg.trim().replace(/^\.\.\./, '')).filter(Boolean)
    if (expected.length === passed.length && expected.every((param, i) => param === passed[i])) found.push({ name: name!, target: target!, index: match.index })
  }
  return found
}

export function validateCodeShape(module: DiscoveredModule, add: (diagnostic: Diagnostic) => void): void {
  const base = { module: module.id }
  for (const file of module.sources) {
    const lines = file.code.split('\n').length
    if (lines > MAX_FILE_LINES) {
      add({ ...base, id: 'FW-CODE-001', severity: 'warning', rule: 'small-files', file: file.file, line: 1, message: `File has ${lines} lines (limit ${MAX_FILE_LINES}): an agent must read all of it to change any part.`, suggestion: 'Split it by responsibility (one service, route or job per file); keep each part next to the code that uses it.' })
    }

    const code = withoutComments(file.code)
    const decorator = /^[ \t]*@[A-Za-z_$][\w$]*(?:\(|[ \t]*$)/m.exec(code)
    if (decorator) {
      add({ ...base, id: 'FW-CODE-002', severity: 'error', rule: 'no-decorators', file: file.file, line: lineAt(code, decorator.index), message: 'Decorators attach behaviour that is not visible where the code runs.', suggestion: 'Use explicit calls: defineRoute, defineJob, middleware lists, or a plain function.' })
    }

    for (const specifier of file.imports) {
      const container = DI_CONTAINERS.find((name) => specifier === name || specifier.startsWith(`${name}/`))
      if (!container) continue
      add({ ...base, id: 'FW-CODE-003', severity: 'error', rule: 'no-di-containers', file: file.file, line: lineAt(file.code, file.code.indexOf(specifier)), message: `"${container}" resolves implementations at runtime, so the code no longer says where they come from.`, suggestion: 'Import the implementation explicitly; for tests, pass dependencies as parameters or use the framework fakes.' })
    }

    const isPublic = file.file === `${module.dir}/public.ts`
    if (!isPublic && isBarrel(file.code)) {
      add({ ...base, id: 'FW-CODE-004', severity: 'warning', rule: 'no-barrels', file: file.file, line: 1, message: 'File only re-exports other files: one more hop before the code.', suggestion: `Import from the file that defines the code. Only ${module.dir}/public.ts re-exports, as the module boundary.` })
    }

    for (const hop of passThroughs(file.code)) {
      add({ ...base, id: 'FW-CODE-005', severity: 'warning', rule: 'no-pass-through-wrappers', file: file.file, line: lineAt(file.code, hop.index), message: `"${hop.name}" only forwards its arguments to ${hop.target}.`, suggestion: `Call ${hop.target} directly, or give ${hop.name} a responsibility of its own.` })
    }
  }

  // Every service must be reachable from a test: directly, or through a route (routes need tests, FW-TEST-001),
  // following imports between the module's own files.
  const byFile = new Map(module.sources.map((file) => [file.file, file]))
  const resolve = (from: SourceFile, specifier: string) => {
    if (!specifier.startsWith('.')) return null
    const target = normalize(join(dirname(from.file), specifier)).replace(/\.ts$/, '')
    return byFile.has(`${target}.ts`) ? `${target}.ts` : byFile.has(`${target}/index.ts`) ? `${target}/index.ts` : null
  }
  const reached = new Set<string>()
  const queue: SourceFile[] = [...module.tests, ...module.sources.filter((file) => file.file.startsWith(`${module.dir}/routes/`))]
  while (queue.length) {
    const file = queue.pop()!
    for (const specifier of file.imports) {
      const target = resolve(file, specifier)
      if (target && !reached.has(target)) {
        reached.add(target)
        queue.push(byFile.get(target)!)
      }
    }
  }
  for (const service of module.sources.filter((file) => file.file.startsWith(`${module.dir}/services/`))) {
    if (reached.has(service.file)) continue
    add({ ...base, id: 'FW-CODE-006', severity: 'warning', rule: 'services-are-tested', file: service.file, line: 1, message: 'No test or route reaches this service.', suggestion: `Add a test next to it in ${module.dir}/tests (fellow make:test ${module.id}.<name>), or remove it if nothing needs it.` })
  }
}
