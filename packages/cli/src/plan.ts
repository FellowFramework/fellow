import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { Diagnostic } from '@fellowframework/core'
import { CLIENT_TYPES_FILE } from '@fellowframework/core/project'
import { EXIT, paint, type Command, type CommandContext, type CommandResult } from './runtime'

export interface PlannedFile {
  path: string
  content: string
  /** `update` rewrites an existing file on purpose (e.g. adding a permission to a manifest). */
  intent?: 'create' | 'update'
}

export interface PlanStep {
  path: string
  action: 'create' | 'update' | 'unchanged' | 'conflict'
}

const MARK: Record<PlanStep['action'], string> = { create: paint.green('create   '), update: paint.yellow('update   '), unchanged: paint.dim('unchanged'), conflict: paint.red('conflict ') }
const line = (step: PlanStep) => `  ${MARK[step.action]} ${step.path}`

/**
 * Generators never write directly: they produce a plan, which is shown (--dry-run)
 * or applied. Re-running a generator is safe: identical files are left untouched and
 * diverging files are reported as conflicts unless --force is given.
 */
export function executePlan(context: CommandContext, files: PlannedFile[], notes: Diagnostic[] = []): CommandResult {
  const dryRun = !!context.flags['dry-run']
  const force = !!context.flags.force
  // The second one would replace the first without a word.
  const twice = files.find(({ path }, index) => files.findIndex((file) => file.path === path) !== index)
  if (twice) throw new Error(`The plan writes ${twice.path} twice.`)
  const steps: PlanStep[] = files.map((file) => {
    const target = join(context.root, file.path)
    if (!existsSync(target)) return { path: file.path, action: 'create' }
    if (readFileSync(target, 'utf8') === file.content) return { path: file.path, action: 'unchanged' }
    return { path: file.path, action: file.intent === 'update' || force ? 'update' : 'conflict' }
  })
  const conflicts = steps.filter((step) => step.action === 'conflict')
  const diagnostics: Diagnostic[] = [
    ...notes,
    ...conflicts.map((step) => ({
      id: 'FW-GEN-001',
      severity: 'error' as const,
      rule: 'generator-does-not-overwrite',
      file: step.path,
      message: 'File already exists with different content.',
      suggestion: 'Review the file, then re-run with --force to overwrite it, or remove it first.',
    })),
  ]
  const applied = !dryRun && conflicts.length === 0
  if (applied) {
    for (const [index, file] of files.entries()) {
      if (steps[index]!.action === 'unchanged') continue
      const target = join(context.root, file.path)
      mkdirSync(dirname(target), { recursive: true })
      writeFileSync(target, file.content)
    }
  }
  return {
    exitCode: conflicts.length > 0 ? EXIT.FAILED : EXIT.OK,
    data: { applied, dryRun, steps },
    diagnostics,
    text: [
      dryRun ? paint.bold('Plan (dry run, nothing written):') : applied ? paint.bold('Applied:') : paint.bold('Not applied:'),
      ...steps.map(line),
    ].join('\n'),
  }
}

/**
 * A generator leaves nothing for the next command to accuse: the types of the client follow the routes and pages it wrote. They are read from
 * the files in a process of their own, because this one may have imported what the generator changed.
 */
export function withClientTypes(command: Command): Command {
  return {
    ...command,
    async run(context) {
      const result = await command.run(context)
      const { applied, dryRun, steps } = (result.data ?? {}) as { applied?: boolean; dryRun?: boolean; steps?: PlanStep[] }
      const target = join(context.root, CLIENT_TYPES_FILE)
      if (!steps || !(applied || (dryRun && !result.exitCode)) || !existsSync(target)) return result
      if (!steps.some(({ path, action }) => action !== 'unchanged' && /^modules\/[^/]+\/(?:routes|pages)\//.test(path))) return result
      const before = readFileSync(target, 'utf8')
      if (applied) Bun.spawnSync([process.execPath, join(import.meta.dir, 'bin.ts'), 'types'], { cwd: context.root, env: { ...process.env, FELLOW_NO_LOG: '1' }, stdout: 'ignore', stderr: 'ignore' })
      if (applied && readFileSync(target, 'utf8') === before) return result
      const step: PlanStep = { path: CLIENT_TYPES_FILE, action: 'update' }
      return { ...result, data: { ...(result.data as object), steps: [...steps, step] }, text: `${result.text}\n${line(step)}` }
    },
  }
}
