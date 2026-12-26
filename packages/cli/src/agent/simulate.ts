import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, normalize, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { hasErrors, type Diagnostic } from '@fellowframework/core'
import { loadProject, validateProject } from '@fellowframework/core/project'
import { ACCESS_FILE, accessRequired, accessState } from './access'
import { APPROVALS_FILE, hashDefineAppKeys, requiredApprovals, type RequiredApproval } from './approvals'
import { validateAgentLayer } from './layer'
import { contractsOf, diffContracts, hashContent, type FileChanges } from './snapshot'
import { affectedTests } from './tests'

export interface SimulatedFile {
  path: string
  content: string
}

export interface SimulationResult {
  safe: boolean
  files: string[]
  diagnostics: Diagnostic[]
  approvals: RequiredApproval[]
  affected: { all: boolean; modules: string[]; files: string[] }
  durationMs: number
}

const FORBIDDEN_PATHS = /(?:^|\/)(?:\.git|\.env(?:\..+)?|node_modules)(?:\/|$)/

export function sanitizeRelativePath(root: string, rawPath: string): string {
  if (!rawPath || isAbsolute(rawPath) || rawPath.includes('\0')) {
    throw new Error(`Invalid simulated path "${rawPath}": paths must be relative and stay inside the project root.`)
  }
  const normalized = normalize(rawPath).replaceAll('\\', '/').replace(/^\.\//, '')
  if (!normalized || normalized === '.' || normalized.startsWith('..') || normalized.includes('/../')) {
    throw new Error(`Invalid simulated path "${rawPath}": path escapes the project root.`)
  }
  if (FORBIDDEN_PATHS.test(normalized)) {
    throw new Error(`Simulated path "${normalized}" is not allowed.`)
  }
  const target = resolve(root, normalized)
  if (!target.startsWith(`${resolve(root)}/`) && target !== resolve(root)) {
    throw new Error(`Simulated path "${rawPath}" escapes the project root.`)
  }
  return normalized
}

function copyProjectForOverlay(source: string, dest: string): void {
  const skip = new Set(['node_modules', '.git', '.output', '.fellow', '.astro', 'storage', 'dist'])
  for (const entry of readdirSync(source, { withFileTypes: true })) {
    if (skip.has(entry.name) || entry.name.startsWith('.env')) continue
    const from = join(source, entry.name)
    const to = join(dest, entry.name)
    if (entry.isDirectory()) cpSync(from, to, { recursive: true })
    else if (entry.isFile()) cpSync(from, to)
  }
  // What a person approved, to say what the change would still need.
  for (const file of [APPROVALS_FILE, ACCESS_FILE]) if (existsSync(join(source, file))) cpSync(join(source, file), join(dest, file))
  const nm = join(source, 'node_modules')
  if (existsSync(nm)) symlinkSync(nm, join(dest, 'node_modules'), 'dir')
}

/**
 * Simulates one or more proposed file changes in an isolated temporary overlay without modifying the project tree.
 * Runs the Architecture Validator, agent-layer checks, approval prediction (including key-level `app.ts` diffing),
 * optional type checking, and affected-test analysis in one call.
 */
export async function simulateChanges(
  root: string,
  proposed: SimulatedFile[],
  options: { typecheck?: (overlayRoot: string) => Promise<Diagnostic[]> } = {},
): Promise<SimulationResult> {
  const started = performance.now()
  if (proposed.length === 0) throw new Error('Provide at least one file to simulate.')
  const normalized = proposed.map((entry) => ({
    path: sanitizeRelativePath(root, entry.path),
    content: entry.content,
  }))
  const overlay = mkdtempSync(join(tmpdir(), 'fellow-simulate-'))
  try {
    copyProjectForOverlay(root, overlay)
    const baselineContracts = await contractsOf(root)
    const baselineAppKeys = hashDefineAppKeys(root)
    const changes: FileChanges = { created: [], modified: [], deleted: [] }
    for (const file of normalized) {
      const existed = existsSync(join(root, file.path))
      if (!existed) changes.created.push(file.path)
      else {
        const before = readFileSync(join(root, file.path))
        if (hashContent(before) !== hashContent(file.content)) changes.modified.push(file.path)
      }
      const target = join(overlay, file.path)
      mkdirSync(dirname(target), { recursive: true })
      writeFileSync(target, file.content)
    }

    const project = await loadProject(overlay)
    const diagnostics: Diagnostic[] = [
      ...project.diagnostics,
      ...validateProject(project),
      ...validateAgentLayer(overlay).diagnostics,
    ]
    if (options.typecheck) {
      const typeDiagnostics = await options.typecheck(overlay)
      diagnostics.push(...typeDiagnostics)
    }
    const overlayContracts = await contractsOf(overlay)
    const approvals = requiredApprovals(
      overlay,
      'simulation',
      changes,
      diffContracts(baselineContracts, overlayContracts),
      { baselineAppKeys, access: accessRequired(accessState(project)) },
    )
    const affected = affectedTests(project, normalized.map((f) => f.path))
    const safe = !hasErrors(diagnostics) && approvals.every((entry) => entry.approved)
    return {
      safe,
      files: normalized.map((f) => f.path),
      diagnostics,
      approvals,
      affected,
      durationMs: Math.round(performance.now() - started),
    }
  } finally {
    rmSync(overlay, { recursive: true, force: true })
  }
}
