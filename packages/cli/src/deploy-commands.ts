import { hasErrors, type Diagnostic } from '@fellowframework/core'
import { analyzeMigration, declaredOperations, invalidOperations, loadProject, validateProject } from '@fellowframework/core/project'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { accessDiagnostics, accessState } from './agent/access'
import { type Approval, approverName, cannotRecord, fileDigest, findApproval, readApprovals, recordApproval } from './agent/approvals'
import { hashContent } from './agent/snapshot'
import { EXIT, UsageError, confirmInteractive, paint, personAtTerminal, renderDiagnostics, type Command, type CommandResult } from './runtime'

/** Target of the `deploy.production` approval. */
export const DEPLOY_TARGET = 'production'
const APPROVALS_FILE = '.fellow/approvals.json'

/** What `fellow deploy` would put in production, as the person who decides reads it. */
export interface Release {
  /** The command `operations.deploy.run` declares. */
  run: string
  commit: string
  title: string
  /** Binds the approval to every file of the commit and to the command. */
  digest: string
  /** The last deploy a person approved, and the commits that came after it. Null when none is known here. */
  since: { commit: string; approvedBy: string; approvedAt: string; commits: string[] } | null
  /** Migrations that came after it. */
  migrations: string[]
  approval: { approvedBy: string; approvedAt: string } | null
}

function git(root: string, ...args: string[]): string | null {
  const { exitCode, stdout } = Bun.spawnSync(['git', '-c', 'core.quotePath=false', ...args], { cwd: root, stdout: 'pipe', stderr: 'ignore' })
  return exitCode === 0 ? stdout.toString().trimEnd() : null
}

/** The release at HEAD, and why it cannot go to production as it is. */
export async function readRelease(root: string): Promise<{ release: Release | null; stops: Diagnostic[] }> {
  const { operations, problems, error } = await declaredOperations(root)
  if (error) return { release: null, stops: [{ id: 'FW-OPS-001', severity: 'error', rule: 'operations-can-be-followed', file: 'app.ts', message: `app.ts could not be loaded: ${error}` }] }
  if (problems.length > 0) return { release: null, stops: invalidOperations(problems) }
  const run = operations?.deploy?.run
  if (!run) throw new UsageError("app.ts does not say how this application is deployed. Declare it: `operations: { deploy: { run: 'bun infra/production.ts' } }` (`fellow docs deployment`).")
  const commit = git(root, 'rev-parse', 'HEAD')
  const top = git(root, 'rev-parse', '--show-toplevel')
  if (!commit || !top) throw new UsageError('`fellow deploy` needs a git repository with a commit: what a person approves is one commit.')
  // Recording the approval changes this file, and committing it must not ask for another one.
  const own = `${git(root, 'rev-parse', '--show-prefix') ?? ''}${APPROVALS_FILE}`
  const stops: Diagnostic[] = []
  const dirty = (git(top, 'status', '--porcelain', '--untracked-files=all') ?? '')
    .split('\n')
    .map((line) => line.slice(3))
    .filter((file) => file && file !== own)
  if (dirty.length > 0) {
    stops.push({
      id: 'FW-DEPLOY-001',
      severity: 'error',
      rule: 'deploy-from-a-commit',
      message: `${dirty.length} file(s) are not in the commit: ${dirty.slice(0, 5).join(', ')}${dirty.length > 5 ? '…' : ''}.`,
      suggestion: 'Commit, stash or ignore them: what is approved, and what goes to production, is the commit.',
    })
  }
  const project = await loadProject(root)
  stops.push(...[...project.diagnostics, ...validateProject(project)].filter((d) => d.severity === 'error'))
  if (!hasErrors(project.diagnostics)) stops.push(...accessDiagnostics(accessState(project), 'error'))

  const tree = (git(top, 'ls-tree', '-r', 'HEAD') ?? '').split('\n').filter((line) => !line.endsWith(`\t${own}`))
  const digest = hashContent(`${tree.join('\n')}\n${run}`)
  const last = readApprovals(root).find((entry) => entry.action === 'deploy.production' && entry.target === DEPLOY_TARGET)
  const known = last?.commit && git(root, 'cat-file', '-t', last.commit) === 'commit' ? last.commit : null
  const files = project.modules.flatMap((module) => module.migrations.map(({ file }) => file))
  const before = known ? new Set((git(root, 'ls-tree', '-r', '--name-only', known) ?? '').split('\n')) : null
  const migrations = before ? files.filter((file) => !before.has(file)) : []
  for (const file of migrations) {
    const [first] = analyzeMigration(readFileSync(join(root, file), 'utf8')).destructive
    if (first && !findApproval(root, 'migration.destructive', file, fileDigest(root, file)!)) {
      stops.push({ id: 'FW-APPROVAL-001', severity: 'error', rule: 'approval-required', file, line: first.line, message: `The release brings a destructive migration nobody approved: ${first.statement.slice(0, 80)}`, suggestion: `Ask a person to run \`fellow approve migration.destructive ${file}\`.` })
    }
  }
  const approval = findApproval(root, 'deploy.production', DEPLOY_TARGET, digest)
  return {
    release: {
      run,
      commit,
      title: git(root, 'log', '-1', '--format=%s') ?? '',
      digest,
      since: known && last ? { commit: known, approvedBy: last.approvedBy, approvedAt: last.approvedAt, commits: (git(root, 'log', '--format=%h %s', `${known}..HEAD`) ?? '').split('\n').filter(Boolean) } : null,
      migrations,
      approval: approval ? { approvedBy: approval.approvedBy, approvedAt: approval.approvedAt } : null,
    },
    stops,
  }
}

/** What the person who approves reads. */
export function describeRelease({ run, commit, title, since, migrations }: Release): string {
  const commits = since?.commits ?? []
  return [
    `release: ${commit.slice(0, 10)} ${title}`,
    `command: ${run}`,
    since
      ? `since the last one (${since.commit.slice(0, 10)}, approved by ${since.approvedBy} on ${since.approvedAt.slice(0, 10)}): ${commits.length} commit(s)`
      : 'no earlier deploy is recorded in .fellow/approvals.json',
    ...commits.slice(0, 15).map((line) => `  ${line}`),
    ...(commits.length > 15 ? [`  and ${commits.length - 15} more`] : []),
    ...(migrations.length > 0 ? [`migrations it brings: ${migrations.join(', ')}`] : []),
  ].join('\n')
}

export async function approveRelease(root: string, release: Release, reason?: string): Promise<Approval> {
  const approval: Approval = {
    action: 'deploy.production',
    target: DEPLOY_TARGET,
    digest: release.digest,
    commit: release.commit,
    approvedBy: await approverName(root),
    approvedAt: new Date().toISOString(),
    ...(reason && { reason }),
  }
  recordApproval(root, approval)
  return approval
}

const refused = (diagnostics: Diagnostic[], release: Release | null): CommandResult => ({ exitCode: EXIT.FAILED, data: { release, deployed: false }, diagnostics, text: renderDiagnostics(diagnostics) })

export const deployCommands: Command[] = [
  {
    name: 'deploy',
    summary: 'Put the commit in production with the command app.ts declares (`operations.deploy.run`), after a person approves it.',
    usage: 'fellow deploy [--check]',
    options: [{ name: 'check', type: 'boolean', description: 'Only say whether this commit is approved (exit 0) or not (exit 1). For the first line of a deploy script or a CI job.' }],
    mutates: true,
    async run(context) {
      const { release, stops } = await readRelease(context.root)
      if (!release || stops.length > 0) return refused(stops, release)
      if (!release.approval) {
        if (context.flags.check || !personAtTerminal(context)) {
          return refused(
            [{ id: 'FW-APPROVAL-001', severity: 'error', rule: 'approval-required', message: `Nobody approved putting ${release.commit.slice(0, 10)} in production.`, suggestion: 'Ask a person to run `fellow deploy` in a terminal, or `fellow approve deploy.production` for somebody else to run it.' }],
            release,
          )
        }
        const readOnly = cannotRecord(context.root)
        if (readOnly) return { exitCode: EXIT.ENVIRONMENT, diagnostics: [{ id: 'FW-ENV-001', severity: 'error', rule: 'environment-ready', message: `The approval could not be recorded in ${APPROVALS_FILE}: ${readOnly}` }] }
        console.log(`${paint.bold('Production deploy')}\n${describeRelease(release)}\n`)
        if (!(await confirmInteractive('Deploy it? [y/N]: '))) return { exitCode: EXIT.FAILED, data: { release, deployed: false }, text: 'Not deployed.' }
        const { approvedBy, approvedAt } = await approveRelease(context.root, release)
        release.approval = { approvedBy, approvedAt }
      }
      const { approvedBy, approvedAt } = release.approval
      if (context.flags.check) return { data: { release }, text: paint.green(`${release.commit.slice(0, 10)} may go to production: approved by ${approvedBy} on ${approvedAt.slice(0, 16).replace('T', ' ')} UTC.`) }
      const shell = process.platform === 'win32' ? ['cmd', '/c', release.run] : ['sh', '-c', release.run]
      const child = Bun.spawn(shell, { cwd: context.root, stdin: 'inherit', stdout: context.json ? 2 : 'inherit', stderr: 'inherit', env: { ...process.env, FELLOW_DEPLOY_COMMIT: release.commit } })
      const exitCode = await child.exited
      if (exitCode !== 0) {
        return refused([{ id: 'FW-DEPLOY-002', severity: 'error', rule: 'deploy-command-succeeds', message: `\`${release.run}\` ended with exit ${exitCode}.`, suggestion: 'The approval still stands for this commit: run `fellow deploy` again once the cause is fixed.' }], release)
      }
      return { data: { release, deployed: true }, text: paint.green(`Deployed ${release.commit.slice(0, 10)}, approved by ${approvedBy}.`) }
    },
  },
]

/** The deploy command app.ts declares, read without running it. */
export function declaredDeploy(root: string): string | null {
  const file = join(root, 'app.ts')
  if (!existsSync(file)) return null
  return /\bdeploy\s*:\s*\{\s*run\s*:\s*(['"`])((?:\\.|(?!\1).)+)\1/.exec(readFileSync(file, 'utf8'))?.[2] ?? null
}
