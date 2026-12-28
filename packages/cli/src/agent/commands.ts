import { existsSync, readFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { FELLOW_VERSION, closeDb, hasErrors, type Diagnostic } from '@fellowframework/core'
import { buildIntelligence, checkSystem, detectStackFromRoot, loadProject, validateProject, type Project } from '@fellowframework/core/project'
import { placeOf } from '../database-address'
import { approveRelease, describeRelease, readRelease } from '../deploy-commands'
import { git } from '../git'
import { executePlan } from '../plan'
import { EXIT, UsageError, confirmInteractive, paint, personAtTerminal, renderDiagnostics, requireArg, type Command, type CommandContext, type CommandResult } from '../runtime'
import { takeAllowed } from './allow'
import { ACCESS_FILE, ACCESS_TARGET, accessState, pendingAccess, writeAccess, type AccessState } from './access'
import { APPROVALS_FILE, APPROVAL_ACTIONS, approverName, cannotRecord, commandDigest, fileDigest, findPendingApprovals, restoreDigest, targetDigest, taskPendingApprovals, tenantDigest, readApprovals, recordApproval, requiredApprovals, type Approval, type ApprovalAction, type PendingApproval } from './approvals'
import { measureAgentFiles, measureMcpTools } from './budget'
import { queryReadOnly } from './db-query'
import { checkDocs } from './docs-check'
import { explainQuery } from './explain'
import { pendingMigrations, planFixes } from './fix'
import { codeDigest, rememberVerified } from './gate'
import {
  evaluatePreToolHook,
  evaluateSessionStartHook,
  evaluateStopHook,
  formatPreToolHookOutput,
  formatSessionStartHookOutput,
  formatStopHookOutput,
  isClaudePayload,
  readHookStdin,
  type HookFormat,
} from './hooks'
import { HOOK_FILES, asksForGate, mergeHooks, renderAgentLayer, validateAgentLayer } from './layer'
import { startMcpServer } from './mcp'
import { embeddingConfigFromEnv, hybridSearch } from './embeddings'
import { buildPack, headOf } from './pack'
import { search } from './rank'
import { planImports, planRename, readsTypes } from './refactor'
import { DOCS_DIR, buildItems } from './search'
import { listSkills, readSkill } from './skills'
import { simulateChanges, type SimulatedFile } from './simulate'
import { contractsOf, diffContracts, diffFiles, hashFiles, withoutIgnored } from './snapshot'
import { TaskInputError, buildEvidence, checkPlan, createTask, directoryHasTests, listTasks, readPlan, resolveTask, writeEvidence } from './tasks'
import { affectedTests, contractsInWords, gitChangedFiles, lastFailedFiles, runTests } from './tests'
import type { ProjectReading } from '../commands'

/** What only the database shows, and a new migration mends. */
const WRITES_MIGRATIONS = new Set(['FW-SQL-008', 'FW-SQL-009', 'FW-SQL-011'])

export interface AgentCommandDeps {
  commands: () => Command[]
  typecheck: (context: CommandContext) => Promise<Diagnostic[]>
  /** All that `fellow check` knows by reading the project, before the tests. */
  read: (context: CommandContext, project: Project) => Promise<ProjectReading>
}

const readIfThere = (root: string, path: string) => (existsSync(join(root, path)) ? readFileSync(join(root, path), 'utf8') : '')

function docsTopics(): { topic: string; title: string; file: string }[] {
  const topics: { topic: string; title: string; file: string }[] = []
  for (const [dir, prefix] of [[DOCS_DIR, ''], [join(DOCS_DIR, 'adr'), 'adr/']] as const) {
    if (!existsSync(dir)) continue
    for (const file of new Bun.Glob('*.md').scanSync(dir)) {
      const path = join(dir, file)
      topics.push({ topic: `${prefix}${file.replace(/\.md$/, '')}`, title: /^# (.+)$/m.exec(readFileSync(path, 'utf8'))?.[1] ?? file, file: path })
    }
  }
  return topics.sort((a, b) => a.topic.localeCompare(b.topic))
}

function taskBaselineChanges(root: string, id: string): string[] {
  const baseline = JSON.parse(readFileSync(join(root, '.fellow', 'tasks', id, 'baseline.json'), 'utf8')) as { files: Record<string, string> }
  const changes = diffFiles(baseline.files, hashFiles(root))
  return [...changes.created, ...changes.modified, ...changes.deleted]
}

const isAccess = ({ action, target }: { action: string; target: string }) => action === 'auth.change' && target === ACCESS_TARGET

/** A build made from git has only what git keeps. */
function ignoredFiles(root: string): string {
  const files = [APPROVALS_FILE, ACCESS_FILE]
  const answer = git(root, ['check-ignore', ...files])
  if (!answer || answer.exitCode > 1) return ''
  const ignored = answer.stdout.trim().split('\n').filter(Boolean)
  return ignored.length > 0
    ? `\n${paint.yellow(`git ignores ${ignored.join(' and ')}: a build made from a clone would be refused.`)} Add to .gitignore: ${ignored.map((file) => `!${file}`).join(' ')}`
    : `\nCommit ${files.join(' and ')}: a build made from a clone needs both.`
}

/** What waits for a person, the lock on access included. */
async function allPending(root: string): Promise<{ pending: PendingApproval[]; access: AccessState }> {
  const access = accessState(await loadProject(root))
  return { pending: await findPendingApprovals(root, access.locked ? pendingAccess(access) : undefined), access }
}

function formatPendingApproval(item: PendingApproval): string {
  return `${paint.yellow('pending')}  ${item.action.padEnd(22)} ${item.target}\n${item.why.split('\n').map((line) => `         ${paint.dim(line)}`).join('\n')}\n         ${paint.dim(`run: ${item.command}`)}`
}

function formatRecordedApproval(approval: Approval): string {
  return `${approval.approvedAt}  ${approval.action.padEnd(22)} ${approval.target}  ${paint.dim(`by ${approval.approvedBy}`)}${approval.reason ? `  ${paint.dim(`— ${approval.reason}`)}` : ''}`
}

function formatApprovalsOutput(pending: PendingApproval[], approvals: Approval[], mode: 'recorded' | 'pending' | 'all'): string {
  if (mode === 'recorded') {
    return approvals.map(formatRecordedApproval).join('\n') || 'No approvals recorded.'
  }
  if (mode === 'pending') {
    if (pending.length === 0) return 'No pending approvals.'
    return `${pending.map(formatPendingApproval).join('\n\n')}\n\n${paint.dim('Run `fellow approve` in a terminal to review and approve interactively.')}`
  }
  const pendingBlock = pending.length > 0 ? pending.map(formatPendingApproval).join('\n\n') : '  (none)'
  const recordedBlock = approvals.length > 0 ? approvals.map(formatRecordedApproval).join('\n') : '  (none)'
  return [
    paint.bold(`Pending approvals (${pending.length}):`),
    pendingBlock,
    ...(pending.length > 0 ? ['', paint.dim('Run `fellow approve` in a terminal to review and approve interactively.')] : []),
    '',
    paint.bold(`Recorded approvals (${approvals.length}):`),
    recordedBlock,
  ].join('\n')
}

export function agentCommands(deps: AgentCommandDeps): Command[] {
  return [
    {
      name: 'context',
      summary: 'Find the contracts, code, migrations, tests, docs and decisions relevant to a task; --pack returns excerpts with origin.',
      usage: 'fellow context <terms...> [--limit 10] [--pack] [--budget 6000] [--task <id>] [--semantic]',
      options: [
        { name: 'limit', type: 'string', description: 'Maximum number of results. Default: 10.' },
        { name: 'pack', type: 'boolean', description: 'Return a context pack: excerpts with file, line range and hash, within a token budget.' },
        { name: 'budget', type: 'string', description: 'Token budget of the pack. Default: 6000.' },
        { name: 'task', type: 'string', description: 'Use the request of a task as the query.' },
        { name: 'semantic', type: 'boolean', description: 'Blend BM25 with cached cosine similarity via bun:sqlite when FELLOW_EMBEDDINGS_URL is set.' },
      ],
      async run(context) {
        let query = context.args.join(' ')
        if (context.flags.task) query = `${query} ${(readPlan(context.root, resolveTask(context.root, String(context.flags.task))) as { request: string }).request}`.trim()
        if (query.trim().length < 2) throw new UsageError('Provide search terms or --task.')
        const project = await loadProject(context.root)
        const items = buildItems(context.root, buildIntelligence(project, []))
        if (context.flags.pack) {
          const pack = buildPack(items, query, Number(context.flags.budget ?? 6000), context.json ? 'json' : 'text')
          return {
            data: pack,
            text: [
              paint.bold(`Context pack · ${pack.usedTokens}/${pack.budgetTokens} tokens`),
              ...pack.entries.map((entry) => `\n${paint.cyan(`── ${headOf(entry)}`)}\n${entry.content}`),
              ...(pack.omitted.length ? ['', paint.dim('Not shown:'), ...pack.omitted.map((item) => paint.dim(`  ${item.kind.padEnd(12)} ${item.name === item.file ? item.file : `${item.name} · ${item.file}`}`))] : []),
            ].join('\n'),
          }
        }
        const limit = Number(context.flags.limit ?? 10)
        const lexical = search(items, query, context.flags.semantic ? Math.max(25, limit) : limit)
        if (context.flags.semantic) {
          const hybrid = await hybridSearch(context.root, items, query, lexical, limit)
          return {
            data: { query, mode: hybrid.mode, cachedHits: hybrid.cachedHits, results: hybrid.results },
            // A search by meaning that fell back to words says so, and why.
            text:
              (hybrid.mode === 'lexical' ? `${paint.dim(`By words only: ${embeddingConfigFromEnv() ? 'the embeddings server did not answer' : 'FELLOW_EMBEDDINGS_URL is not set'}.`)}\n` : '') +
              (hybrid.results.map((result) => `${paint.bold(result.kind.padEnd(12))} ${result.name}\n             ${paint.cyan(`${result.file}${result.line ? `:${result.line}` : ''}`)}  ${paint.dim(result.summary)}`).join('\n') || 'No matches.'),
          }
        }
        return {
          data: { query, results: lexical },
          text: lexical.map((result) => `${paint.bold(result.kind.padEnd(12))} ${result.name}\n             ${paint.cyan(`${result.file}${result.line ? `:${result.line}` : ''}`)}  ${paint.dim(result.summary)}`).join('\n') || 'No matches.',
        }
      },
    },
    {
      name: 'docs',
      summary: 'Read the framework documentation and architecture decisions shipped with the installed version.',
      usage: 'fellow docs [topic]',
      async run(context) {
        const topics = docsTopics()
        const topic = context.args[0]
        if (!topic) return { data: { version: FELLOW_VERSION, topics: topics.map(({ topic, title }) => ({ topic, title })) }, text: topics.map((entry) => `${entry.topic.padEnd(36)} ${entry.title}`).join('\n') }
        const found = topics.find((entry) => entry.topic === topic) ?? topics.find((entry) => entry.topic.startsWith(topic))
        if (!found) throw new UsageError(`Unknown topic "${topic}". Available: ${topics.map((entry) => entry.topic).join(', ')}.`)
        const content = readFileSync(found.file, 'utf8')
        return { data: { version: FELLOW_VERSION, topic: found.topic, content }, text: content }
      },
    },
    {
      name: 'docs:check',
      summary: 'Detect outdated documentation: unknown commands, options, diagnostic ids, imports and paths.',
      usage: 'fellow docs:check [paths...] [--framework]',
      options: [{ name: 'framework', type: 'boolean', description: 'Check the framework documentation and skills instead of the project docs.' }],
      async run(context) {
        for (const entry of context.args) {
          const target = entry.startsWith('/') ? entry : join(context.root, entry)
          if (!existsSync(target)) throw new UsageError(`Path "${entry}" does not exist.`)
        }
        const result = checkDocs(context.root, deps.commands(), context.flags.framework ? 'framework' : 'project', context.args)
        return { exitCode: hasErrors(result.diagnostics) ? EXIT.FAILED : EXIT.OK, data: { files: result.files }, diagnostics: result.diagnostics, text: renderDiagnostics(result.diagnostics) || paint.green(`${result.files} document(s) checked, no problems.`) }
      },
    },
    {
      name: 'test',
      summary: 'Run tests with a structured report, separating code, environment and infrastructure failures.',
      usage: 'fellow test [files...] [--affected [--since <ref>] | --task <id>] [--failed] [--module <id>] [--cases] [--aot]',
      options: [
        { name: 'affected', type: 'boolean', description: 'Only tests of changed modules and of modules that depend on them (git changes, or the task baseline with --task).' },
        { name: 'since', type: 'string', description: 'Git reference for --affected. Default: HEAD.' },
        { name: 'task', type: 'string', description: 'Use the changes since the baseline of a task.' },
        { name: 'failed', type: 'boolean', description: 'Rerun the test files that failed in the last run.' },
        { name: 'module', type: 'string', description: 'Only tests of this module.' },
        { name: 'cases', type: 'boolean', description: 'Include every test case in the report.' },
        { name: 'aot', type: 'boolean', description: 'Compile the tests and the code they import to machine code, as `fellow build` does, and run that: what differs from the interpreter shows here, and not in production (experimental in Bun).' },
      ],
      async run(context) {
        const project = await loadProject(context.root)
        let files = [...context.args]
        let selection: Record<string, unknown> = { mode: files.length ? 'files' : 'all' }
        if (context.flags.failed) {
          files = lastFailedFiles(context.root)
          selection = { mode: 'failed', files }
          if (files.length === 0) return { data: { selection, tests: 0 }, text: 'No failed tests recorded in the last run.' }
        } else if (context.flags.affected || context.flags.task) {
          const changed = context.flags.task ? taskBaselineChanges(context.root, resolveTask(context.root, String(context.flags.task))) : gitChangedFiles(context.root, String(context.flags.since ?? 'HEAD'))
          if (!changed) throw new UsageError('Cannot determine changed files: not a git repository. Use --task <id>.')
          const affected = affectedTests(project, changed)
          const everything = affected.all && directoryHasTests(context.root)
          files = everything ? [] : affected.files
          selection = { mode: 'affected', changed, modules: affected.modules, all: affected.all }
          if (files.length === 0 && !everything) return { data: { selection, tests: 0 }, text: 'No tests affected by the changes.' }
        } else if (context.flags.module) {
          const module = project.modules.find((entry) => entry.id === context.flags.module)
          if (!module) throw new UsageError(`Module "${context.flags.module}" not found.`)
          files = module.tests.map((test) => test.file)
          selection = { mode: 'module', module: module.id }
        }
        const { summary, diagnostics } = await runTests(context.root, { files: files.map((file) => (file.startsWith('.') || file.startsWith('/') ? file : `./${file}`)), cases: !!context.flags.cases, aot: !!context.flags.aot, output: context.json })
        return {
          exitCode: summary.category === 'pass' ? EXIT.OK : summary.category === 'environment' || summary.category === 'infrastructure' ? EXIT.ENVIRONMENT : EXIT.FAILED,
          data: { selection, ...summary },
          diagnostics,
          text: summary.category === 'environment' ? renderDiagnostics(diagnostics) : `Tests: ${summary.tests - summary.failures}/${summary.tests} passed (${summary.category})${summary.failed.length ? `\n${summary.failed.map((test) => `  ${paint.red('✗')} ${test.name}  ${paint.dim(`${test.file}:${test.line ?? ''}`)}`).join('\n')}` : ''}${summary.contracts ? `\n${contractsInWords(summary.contracts, 10)}` : ''}`,
        }
      },
    },
    {
      name: 'fix',
      summary: 'Apply mechanical, safe fixes for diagnostics (plan first with --dry-run).',
      usage: 'fellow fix [--dry-run] [--no-types] [--id FW-...]',
      options: [
        { name: 'dry-run', type: 'boolean', description: 'Show the fixes without writing files.' },
        { name: 'no-types', type: 'boolean', description: 'Skip the type checker, which says what import is missing: one is written when only one place exports the name.' },
        { name: 'id', type: 'string', description: 'Only fix diagnostics with this id. FW-SQL-008, FW-SQL-009 and FW-SQL-011, which change migrations, are fixed only when asked for by it, and need the database.' },
      ],
      mutates: true,
      async run(context) {
        const project = await loadProject(context.root)
        const { generateClientTypes, CLIENT_TYPES_FILE } = await import('@fellowframework/core/project')
        let diagnostics = validateProject(project)
        const generated = join(context.root, CLIENT_TYPES_FILE)
        if (existsSync(join(context.root, 'src')) && !hasErrors(project.diagnostics) && (!existsSync(generated) || readFileSync(generated, 'utf8') !== generateClientTypes(project))) {
          diagnostics.push({ id: 'FW-GEN-003', severity: 'error', rule: 'generated-client-up-to-date', file: CLIENT_TYPES_FILE, message: 'Client types out of date.' })
        }
        if (WRITES_MIGRATIONS.has(String(context.flags.id))) {
          const report = await checkSystem(project, null).finally(() => closeDb())
          const missing = report.notVerified.find(({ rules }) => rules.includes(String(context.flags.id)))
          // What the text of the migrations says is mended there, when the database tells which of them did not run.
          const written = report.diagnostics.some(({ id, data }) => id === context.flags.id && data?.written) && (await pendingMigrations(project))
          if (missing && !written) return { exitCode: EXIT.ENVIRONMENT, diagnostics: [{ id: 'FW-ENV-002', severity: 'error', rule: 'environment-ready', message: `${context.flags.id} is read from the database, and ${missing.reason}.`, suggestion: 'Run `fellow doctor`.' }] }
          diagnostics.push(...takeAllowed(context.root, report.diagnostics).diagnostics)
        }
        if (context.flags.id) diagnostics = diagnostics.filter((d) => d.id === context.flags.id)
        const { files, outcomes } = await planFixes(context, project, diagnostics)
        const wanted = context.flags.id === undefined || String(context.flags.id).startsWith('TS')
        if (wanted && !context.flags['no-types'] && readsTypes(context.root)) {
          // The other fixes do not wait for a compiler that does not open.
          const typed = await planImports(context.root, files).catch((cause: Error) => ({ files: [], outcomes: [{ diagnostic: 'FW-ENV-008', status: 'skipped' as const, description: `The imports that are missing were not looked for: ${cause.message.split('\n')[0]}` }] }))
          files.push(...typed.files.filter(({ path }) => !files.some((file) => file.path === path)))
          outcomes.push(...typed.outcomes)
        }
        const plan = executePlan(context, files)
        const fixed = outcomes.filter((outcome) => outcome.status === 'fixed')
        return {
          exitCode: plan.exitCode,
          data: { ...(plan.data as object), outcomes },
          diagnostics: plan.diagnostics,
          text: [
            ...outcomes.map((outcome) => `${outcome.status === 'fixed' ? paint.green('fix ') : paint.dim('skip')} ${paint.bold(outcome.diagnostic)} ${paint.cyan(outcome.file ?? '')}\n     ${outcome.description}`),
            '',
            fixed.length ? plan.text : 'Nothing to fix automatically.',
          ].join('\n'),
        }
      },
    },
    {
      name: 'rename',
      summary: 'Rename what a file declares, in every file that uses it (`.vue` too), through the compiler. Nothing is written when the new name breaks a type.',
      usage: 'fellow rename <file> <name> <new-name> [--dry-run]',
      options: [{ name: 'dry-run', type: 'boolean', description: 'Show the files that change without writing them.' }],
      mutates: true,
      async run(context) {
        const [file, symbol, to] = [requireArg(context, 0, 'file').replace(/^\.\//, ''), requireArg(context, 1, 'name'), requireArg(context, 2, 'new-name')]
        if (!existsSync(join(context.root, file))) throw new UsageError(`File not found: ${file}.`)
        if (!/^[\p{ID_Start}$_][\p{ID_Continue}$]*$/u.test(to)) throw new UsageError(`"${to}" is not a name.`)
        const { files, broken, left } = await planRename(context.root, file, symbol, to)
        const data = { files: files.map(({ file: path, lines }) => ({ file: path, lines })), mentions: left }
        if (broken.length > 0) {
          // One name taken twice makes many errors, and the first ones say it.
          const shown = broken.slice(0, 3).map((diagnostic) => ({ ...diagnostic, message: diagnostic.message.split('\n')[0]!.slice(0, 300) }))
          const why = `Nothing was written: with ${to}, the types of the application have ${broken.length} new error(s).`
          return { exitCode: EXIT.FAILED, data: { ...data, applied: false, broken: broken.length }, diagnostics: shown, text: `${renderDiagnostics(shown)}\n\n${why}` }
        }
        const plan = executePlan(context, files.map(({ file: path, text }) => ({ path, content: text, intent: 'update' as const })))
        return {
          exitCode: plan.exitCode,
          data: { ...(plan.data as object), ...data },
          diagnostics: plan.diagnostics,
          text: `${plan.text}${left.length > 0 ? `\n\nStill written as text, for you to decide:\n${left.slice(0, 10).map((at) => `  ${at.file}:${at.line}`).join('\n')}${left.length > 10 ? `\n  and ${left.length - 10} more` : ''}` : ''}`,
        }
      },
    },
    {
      name: 'task:new',
      summary: 'Start a task: record a baseline and write a plan skeleton with the context relevant to the request; with --test and --module/--file, a complete plan for a small change.',
      usage: 'fellow task:new "<request>" [--module <id> --new-module <id> --file <path> --test "<test name>" ...]',
      options: [
        { name: 'test', type: 'string', multiple: true, description: 'Small change: a test that will prove it ("suite > name", part of it, a *.test.ts file, or a test directory). Repeat for more. Needs --module, --new-module or --file.' },
        { name: 'module', type: 'string', multiple: true, description: 'Small change: a module the change stays in. Repeat for more. Needs --test.' },
        { name: 'new-module', type: 'string', multiple: true, description: 'Small change: a module the change creates. Repeat for more. Needs --test.' },
        { name: 'file', type: 'string', multiple: true, description: 'Small change: a file or directory prefix outside modules included in scope (e.g. package.json, bun.lock, .agents/skills/). Repeat for more. Needs --test.' },
      ],
      mutates: true,
      async run(context) {
        const request = context.args.join(' ').trim()
        if (!request) throw new UsageError('Describe the request: fellow task:new "<request>".')
        const tests = (context.lists?.test ?? []).map((test) => test.trim()).filter(Boolean)
        const listed = (name: string) => (context.lists?.[name] ?? []).flatMap((value) => value.split(',')).map((value) => value.trim()).filter(Boolean)
        const [modules, newModules, files] = [listed('module'), listed('new-module'), listed('file')]
        const hasScope = modules.length + newModules.length + files.length > 0
        if ((tests.length > 0) !== hasScope) {
          throw new UsageError('A small-change plan needs both --test (what proves it) and --module, --new-module or --file (where it stays): pass both, or neither for a full plan.')
        }
        let task: Awaited<ReturnType<typeof createTask>>
        try {
          task = await createTask(context.root, request, tests.length > 0 ? { tests, modules, newModules, files } : undefined)
        } catch (cause) {
          if (cause instanceof TaskInputError) throw new UsageError(cause.message)
          throw cause
        }
        const next = task.complete
          ? ['Make the change and write the tests named in --test', `fellow task:evidence ${task.id}`]
          : [`Fill in ${task.planFile}`, `fellow task:check ${task.id}`]
        return {
          data: { id: task.id, plan: task.planFile, complete: task.complete, context: task.context, next },
          text: `${paint.bold(`Task ${task.id}`)}\nPlan: ${task.planFile}${task.complete ? ' (complete: small change)' : ''}\n\nRelevant context:\n${task.context.map((result) => `  ${result.kind.padEnd(12)} ${result.name}  ${paint.dim(result.file)}`).join('\n') || '  (nothing matched)'}\n\nNext: ${task.complete ? `make the change and its tests, then \`fellow task:evidence ${task.id}\`` : `fill in the plan, then \`fellow task:check ${task.id}\``}.`,
        }
      },
    },
    {
      name: 'task:check',
      summary: 'Validate a task plan: completeness, traceability, consistency with the project and predicted approvals.',
      usage: 'fellow task:check <id>',
      async run(context) {
        const id = resolveTask(context.root, requireArg(context, 0, 'id'))
        const result = await checkPlan(context.root, id)
        return {
          exitCode: result.valid ? EXIT.OK : EXIT.FAILED,
          data: { task: id, valid: result.valid, predictedApprovals: result.predictedApprovals },
          diagnostics: result.diagnostics,
          text: `${renderDiagnostics(result.diagnostics) || paint.green(`Plan ${id} is valid.`)}${result.predictedApprovals.length ? `\n\nApprovals likely needed:\n${result.predictedApprovals.map((approval) => `  ${approval.action}: ${approval.why}`).join('\n')}` : ''}`,
        }
      },
    },
    {
      name: 'task:evidence',
      summary: 'Build the Evidence Report of a task from verifiable facts: diff, contracts, migrations, checks, tests, acceptance, approvals.',
      usage: 'fellow task:evidence <id> [--no-tests] [--no-types]',
      options: [
        { name: 'no-tests', type: 'boolean', description: 'Do not run the tests (the report will say so).' },
        { name: 'no-types', type: 'boolean', description: 'Do not run the type checker (the report will say so).' },
      ],
      async run(context) {
        const id = resolveTask(context.root, requireArg(context, 0, 'id'))
        const code = codeDigest(context.root)
        const evidence = await buildEvidence(context.root, id, { tests: !context.flags['no-tests'], types: !context.flags['no-types'], read: (project) => deps.read(context, project) })
        const written = writeEvidence(context.root, evidence)
        if (evidence.tests?.category === 'pass' && evidence.checks.types) rememberVerified(context.root, { evidence: { code, task: id } })
        const { diagnostics, ...data } = evidence
        return {
          exitCode: evidence.status === 'complete' ? EXIT.OK : EXIT.FAILED,
          data: { ...data, report: written },
          diagnostics: diagnostics.filter((d) => d.severity === 'error'),
          text: `${paint.bold(`Evidence ${id}: ${evidence.status}`)}\n${evidence.reasons.map((reason) => `  - ${reason}`).join('\n')}\nReport: ${written.markdown}`,
        }
      },
    },
    {
      name: 'task:list',
      summary: 'List tasks and the status of their last Evidence Report.',
      usage: 'fellow task:list',
      async run(context) {
        const tasks = listTasks(context.root).map((id) => {
          const file = join(context.root, '.fellow', 'tasks', id, 'evidence.json')
          const evidence = existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as { status: string; generatedAt: string }) : null
          return { id, request: (readPlan(context.root, id) as { request?: string }).request ?? '', status: evidence?.status ?? 'no evidence', evidenceAt: evidence?.generatedAt ?? null }
        })
        return { data: { tasks }, text: tasks.map((task) => `${task.id.padEnd(40)} ${task.status.padEnd(18)} ${paint.dim(task.request.slice(0, 60))}`).join('\n') || 'No tasks.' }
      },
    },
    {
      name: 'approve',
      summary: 'Record a human approval interactively (for a specific action/target, a task, or all pending items), or list approvals with `fellow approve list`.',
      usage: `fellow approve [list | <task> | <${Object.keys(APPROVAL_ACTIONS).join('|')}> <target>] [--reason "..."] [--pending]`,
      options: [
        { name: 'reason', type: 'string', description: 'Why the action is approved (recorded).' },
        { name: 'pending', type: 'boolean', description: 'With `fellow approve list`: list only pending approvals.' },
      ],
      mutates: true,
      async run(context) {
        const first = context.args[0]
        if (first === 'list') {
          if (context.args.length > 1) throw new UsageError('`fellow approve list` does not take extra arguments. Use `--pending` to show only pending approvals.')
          if (context.flags.reason) throw new UsageError('`--reason` cannot be used with `fellow approve list`.')
          const { pending } = await allPending(context.root)
          if (context.flags.pending) {
            return { data: { pending }, text: formatApprovalsOutput(pending, [], 'pending') }
          }
          const approvals = readApprovals(context.root)
          return { data: { pending, approvals }, text: formatApprovalsOutput(pending, approvals, 'all') }
        }
        if (context.flags.pending) {
          throw new UsageError('`--pending` can only be used with `fellow approve list` or `fellow approvals --pending`.')
        }
        if (context.args.length > 2) {
          throw new UsageError('Too many arguments. Run `fellow help approve`.')
        }
        if (!personAtTerminal(context)) {
          return { exitCode: EXIT.USAGE, diagnostics: [{ id: 'FW-APPROVAL-002', severity: 'error', rule: 'approvals-are-human', message: 'Approvals must be given interactively by a person, in a terminal.', suggestion: 'Ask a human to run this command.' }] }
        }
        const readOnly = cannotRecord(context.root)
        if (readOnly) {
          return { exitCode: EXIT.ENVIRONMENT, diagnostics: [{ id: 'FW-ENV-001', severity: 'error', rule: 'environment-ready', message: `The approval could not be recorded in .fellow/approvals.json: ${readOnly}`, suggestion: 'Run it as a user who may write there. In an image, create the directory for the user who runs it (`fellow docs deployment`).' }] }
        }
        const reason = context.flags.reason ? String(context.flags.reason) : undefined
        const approvePending = async (items: PendingApproval[], access: AccessState): Promise<CommandResult> => {
          const who = approverName(context.root)
          const recorded: Approval[] = []
          if (items.length > 1) console.log(`${paint.bold(`Pending approvals (${items.length}):`)}\n`)
          for (let index = 0; index < items.length; index++) {
            const item = items[index]!
            const prefix = items.length > 1 ? `[${index + 1}/${items.length}] ` : ''
            console.log(`${paint.bold(`${prefix}${APPROVAL_ACTIONS[item.action]}`)}\n  action: ${item.action}\n  target: ${item.target}\n${item.why.split('\n').map((line) => `  ${line}`).join('\n')}\n`)
            if (await confirmInteractive('Approve? [y/N]: ')) {
              const approval: Approval = {
                action: item.action,
                target: item.target,
                digest: item.digest,
                approvedBy: who,
                approvedAt: new Date().toISOString(),
                ...(reason && { reason }),
              }
              // What was on the screen, not what the code says by now.
              if (isAccess(item)) writeAccess(context.root, access.now)
              recordApproval(context.root, approval)
              recorded.push(approval)
              if (items.length > 1) console.log(`${paint.green('Approved.')}\n`)
            } else if (items.length > 1) {
              console.log(`${paint.dim('Skipped.')}\n`)
            }
          }
          if (recorded.length === 0) {
            return { exitCode: EXIT.FAILED, data: { approved: [], pending: items }, text: items.length > 1 ? 'No approvals recorded.' : 'Not approved.' }
          }
          const remaining = items.length - recorded.length
          return {
            data: items.length === 1 ? recorded[0] : { approved: recorded, remaining },
            text:
              items.length === 1
                ? `${paint.green(`Approved by ${who}. Recorded in .fellow/approvals.json.`)}${items.some(isAccess) ? ignoredFiles(context.root) : ''}`
                : paint.green(`Approved ${recorded.length} of ${items.length} pending approval(s).${remaining > 0 ? ` ${remaining} still pending.` : ''}`),
          }
        }

        if (!first) {
          const { pending, access } = await allPending(context.root)
          if (pending.length === 0) return { data: { approved: [], pending: [] }, text: 'No pending approvals.' }
          return approvePending(pending, access)
        }

        if (first === 'deploy.production') {
          const { release, stops } = await readRelease(context.root)
          if (!release || stops.length > 0) return { exitCode: EXIT.FAILED, data: { release }, diagnostics: stops, text: renderDiagnostics(stops) }
          if (release.approval) return { data: { release }, text: `${release.commit.slice(0, 10)} is approved already, by ${release.approval.approvedBy}.` }
          console.log(`${paint.bold(APPROVAL_ACTIONS[first])}\n${describeRelease(release)}\n`)
          if (!(await confirmInteractive('Approve? [y/N]: '))) return { exitCode: EXIT.FAILED, text: 'Not approved.' }
          const approval = await approveRelease(context.root, release, reason)
          return { data: approval, text: paint.green(`Approved by ${approval.approvedBy}. \`fellow deploy\` runs it.`) }
        }

        if (context.args.length === 1 && first !== 'auth.change') {
          if (first in APPROVAL_ACTIONS) {
            throw new UsageError(`Missing argument <target> for "${first}". Run \`fellow approve\` to review pending approvals or \`fellow approve <task>\` to approve a task.`)
          }
          let id: string
          try {
            id = resolveTask(context.root, first)
          } catch (cause) {
            if (cause instanceof UsageError && cause.message.startsWith('Ambiguous task')) throw cause
            throw new UsageError(`Unknown action or task "${first}". Use \`fellow approve list\`, a task id/prefix, or one of: ${Object.keys(APPROVAL_ACTIONS).join(', ')}.`)
          }
          const access = accessState(await loadProject(context.root))
          const pending = await taskPendingApprovals(context.root, id, { access: access.locked ? pendingAccess(access) : undefined })
          if (pending.length === 0) return { data: { task: id, approved: [], pending: [] }, text: `No pending approvals for task ${id}.` }
          return approvePending(pending, access)
        }

        const action = first as ApprovalAction
        const target = context.args[1] ?? ACCESS_TARGET
        if (!(action in APPROVAL_ACTIONS)) throw new UsageError(`Unknown action "${action}". Actions: ${Object.keys(APPROVAL_ACTIONS).join(', ')}.`)
        if (isAccess({ action, target })) {
          const access = accessState(await loadProject(context.root))
          // The first approval turns the lock on in an application that does not declare it.
          const item = pendingAccess(access.locked ? access : { ...access, locked: true, problem: 'nobody approved it yet' })
          return item ? approvePending([item], access) : { data: { approved: [], pending: [] }, text: 'Nothing waits: the code gives no more access than a person approved.' }
        }
        let resolvedTarget = target
        let digest: string | null
        let why: string
        if (action === 'migration.destructive' || action === 'backup.restore' || action === 'module.publish') {
          // As the commands that ask for the approval write it.
          resolvedTarget = relative(context.root, resolve(context.root, target))
          if (action === 'backup.restore') {
            const database = process.env.DATABASE_URL
            if (!database) throw new UsageError('DATABASE_URL is not set: an approval to restore is for one database.')
            digest = restoreDigest(context.root, resolvedTarget, database)
            why = `replace the data of the database ${placeOf(database)} with this copy (run \`fellow backup:verify\` first)`
          } else {
            digest = fileDigest(context.root, resolvedTarget)
            why = action === 'module.publish' ? `publish package ${target} (check \`fellow module:verify ${target}\` first)` : `migration ${target}`
          }
          if (!digest) throw new UsageError(`File "${target}" not found.`)
        } else if (action === 'entitlement.change' || (action === 'secrets' && target.startsWith('apikey:'))) {
          const database = process.env.DATABASE_URL
          if (!database) throw new UsageError('DATABASE_URL is not set: an approval of a command is for one database.')
          digest = commandDigest(target, database)
          why = `run \`fellow ${target}\`, once, on the database ${placeOf(database)}`
        } else if (action === 'module.uninstall') {
          digest = targetDigest(action, target)
          why = `uninstall module ${target} (data is kept)`
        } else if (action === 'tenant.cross') {
          digest = tenantDigest(target)
          why = `cross-tenant access to the data of tenant ${target} (export)`
        } else {
          const id = resolveTask(context.root, target)
          resolvedTarget = id
          const baseline = JSON.parse(readFileSync(join(context.root, '.fellow', 'tasks', id, 'baseline.json'), 'utf8'))
          const required = requiredApprovals(
            context.root,
            id,
            diffFiles(withoutIgnored(context.root, baseline.files), hashFiles(context.root)),
            diffContracts(baseline.contracts, await contractsOf(context.root)),
          ).find((entry) => entry.action === action)
          digest = required?.digest ?? (await import('./snapshot')).hashContent(`${action}:${id}`)
          why = required?.why ?? 'declared by the task plan'
        }
        console.log(`${paint.bold(APPROVAL_ACTIONS[action])}\n  target: ${resolvedTarget}\n  ${why}\n`)
        if (!(await confirmInteractive('Approve? [y/N]: '))) return { exitCode: EXIT.FAILED, text: 'Not approved.' }
        const approval = { action, target: resolvedTarget, digest, approvedBy: approverName(context.root), approvedAt: new Date().toISOString(), ...(reason && { reason }) }
        recordApproval(context.root, approval)
        return { data: approval, text: paint.green(`Approved by ${approval.approvedBy}. Recorded in .fellow/approvals.json.`) }
      },
    },
    {
      name: 'approvals',
      summary: 'List recorded or pending human approvals.',
      usage: 'fellow approvals [--pending] [--all]',
      options: [
        { name: 'pending', type: 'boolean', description: 'List only pending approvals detected from active tasks.' },
        { name: 'all', type: 'boolean', description: 'List both pending and recorded approvals.' },
      ],
      async run(context) {
        if (context.flags.pending && context.flags.all) {
          throw new UsageError('Use either --pending or --all, not both.')
        }
        if (context.flags.pending) {
          const { pending } = await allPending(context.root)
          return { data: { pending }, text: formatApprovalsOutput(pending, [], 'pending') }
        }
        if (context.flags.all) {
          const [{ pending }, approvals] = [await allPending(context.root), readApprovals(context.root)]
          return { data: { pending, approvals }, text: formatApprovalsOutput(pending, approvals, 'all') }
        }
        const approvals = readApprovals(context.root)
        return { data: { approvals }, text: formatApprovalsOutput([], approvals, 'recorded') }
      },
    },
    {
      name: 'skills',
      summary: 'List the official agent skills (versioned workflows), or print one.',
      usage: 'fellow skills [name]',
      async run(context) {
        const name = context.args[0]
        if (!name) {
          const skills = listSkills().map(({ body, file, ...skill }) => skill)
          return { data: { skills }, text: skills.map((skill) => `${paint.bold(skill.name.padEnd(18))} ${skill.description}`).join('\n') }
        }
        const skill = readSkill(name)
        if (!skill) throw new UsageError(`Unknown skill "${name}". Run \`fellow skills\`.`)
        return { data: skill, text: skill.body }
      },
    },
    {
      name: 'skills:install',
      summary: 'Copy the official skills into the project for agents that discover skills from a directory.',
      usage: 'fellow skills:install [--target .agents/skills]',
      options: [
        { name: 'target', type: 'string', description: 'Directory to install into. Default: .agents/skills (use .claude/skills for Claude Code).' },
        { name: 'dry-run', type: 'boolean', description: 'Show the plan without writing files.' },
        { name: 'force', type: 'boolean', description: 'Overwrite modified skills.' },
      ],
      mutates: true,
      async run(context) {
        const target = String(context.flags.target ?? '.agents/skills')
        const files = listSkills().map((skill) => ({ path: `${target}/${skill.name}/SKILL.md`, content: readFileSync(skill.file, 'utf8') }))
        return executePlan(context, files)
      },
    },
    {
      name: 'agent:setup',
      summary: 'Generate the layered .agents/ (and optional .claude/) architecture: scoped rules, skills, custom subagents, and lifecycle hooks.',
      usage: 'fellow agent:setup [--dry-run] [--force] [--no-hooks] [--no-skills] [--claude] | --gate [--dry-run]',
      options: [
        { name: 'dry-run', type: 'boolean', description: 'Show the plan without writing files.' },
        { name: 'force', type: 'boolean', description: 'Overwrite existing files with different content.' },
        { name: 'no-hooks', type: 'boolean', description: 'Skip generating lifecycle hook configs.' },
        { name: 'no-skills', type: 'boolean', description: 'Skip copying official skills.' },
        { name: 'claude', type: 'boolean', description: 'Also generate native Claude Code .claude/{rules,skills,agents,settings.json}.' },
        { name: 'gate', type: 'boolean', description: 'Check what an agent changed before its turn ends (`fellow hook stop --check`), as new projects do. Changes only the files of the hooks.' },
      ],
      mutates: true,
      async run(context) {
        const project = await loadProject(context.root)
        const { blueprint } = detectStackFromRoot(context.root, project)
        const includeClaude = context.flags.claude !== undefined ? Boolean(context.flags.claude) : blueprint.answers.assistants.includes('claude') || existsSync(join(context.root, 'CLAUDE.md'))
        const files = renderAgentLayer(blueprint, {
          includeHooks: !context.flags['no-hooks'],
          includeSkills: !context.flags['no-skills'],
          includeClaude,
          gate: !!context.flags.gate || HOOK_FILES.some((path) => asksForGate(readIfThere(context.root, path))),
        })
        if (!context.flags.gate) return executePlan(context, files)
        const hooks = files.filter(({ path }) => HOOK_FILES.includes(path)).map((file) => {
          const current = readIfThere(context.root, file.path)
          const content = current ? mergeHooks(file.path, current, file.content) : file.content
          if (content === null) throw new UsageError(`${file.path} is not valid JSON: fix it first (\`fellow agent:check\`).`)
          return { ...file, content, intent: current ? ('update' as const) : undefined }
        })
        return executePlan(context, hooks)
      },
    },
    {
      name: 'agent:check',
      summary: 'Validate the layered .agents/ and .claude/ configuration (rules frontmatter, skills, custom subagent tools, hooks schema, and context budgets).',
      usage: 'fellow agent:check [--strict]',
      options: [{ name: 'strict', type: 'boolean', description: 'Treat warnings (such as context budget alerts) as failures.' }],
      async run(context) {
        const layer = validateAgentLayer(context.root)
        const docDirs = ['.agents', '.claude'].filter((dir) => existsSync(join(context.root, dir)))
        const docs = docDirs.length > 0 ? checkDocs(context.root, deps.commands(), 'project', docDirs) : { files: 0, diagnostics: [] }
        const diagnostics = [...layer.diagnostics, ...docs.diagnostics]
        const failed = hasErrors(diagnostics) || (!!context.flags.strict && diagnostics.some((d) => d.severity === 'warning'))
        return {
          exitCode: failed ? EXIT.FAILED : EXIT.OK,
          data: { checkedFiles: layer.checkedFiles, docFiles: docs.files },
          diagnostics,
          text: renderDiagnostics(diagnostics) || paint.green(`${layer.checkedFiles} agent customization file(s) checked, no problems.`),
        }
      },
    },
    {
      name: 'agent:budget',
      summary: 'Estimate the tokens the project puts in front of a coding agent before its first task: instruction files, always-on rules, skill and subagent descriptions, and the fellow MCP tools.',
      usage: 'fellow agent:budget [--no-mcp]',
      options: [{ name: 'no-mcp', type: 'boolean', description: 'Do not start `fellow mcp` to measure its tools.' }],
      async run(context) {
        const assistants = measureAgentFiles(context.root)
        const mcp = context.flags['no-mcp'] ? undefined : await measureMcpTools(context.root, join(import.meta.dir, '..', 'bin.ts'))
        const k = (tokens: number) => (tokens >= 1000 ? `${(tokens / 1000).toFixed(1)}K` : String(tokens))
        const lines = assistants.map((entry) => {
          const heaviest = entry.parts
            .filter((part) => part.load === 'always')
            .sort((a, b) => b.tokens - a.tokens)
            .slice(0, 3)
            .map((part) => `${part.file} ${k(part.tokens)}`)
            .join(', ')
          return `  ${entry.assistant.padEnd(12)} always ${k(entry.alwaysTokens).padStart(6)}   on demand ${k(entry.onDemandTokens).padStart(6)}${heaviest ? paint.dim(`   largest: ${heaviest}`) : ''}`
        })
        const mcpLine = !mcp
          ? []
          : mcp.error
            ? [paint.yellow(`  fellow mcp   could not be measured: ${mcp.error}`)]
            : [`  fellow mcp   ${k(mcp.tokens).padStart(6)} for ${mcp.tools} tools${mcp.declared ? ' (declared in .mcp.json: upfront in clients that load every tool, deferred by Claude Code)' : paint.dim(' (not declared in .mcp.json)')}`]
        return {
          data: { estimate: 'chars/4', assistants, ...(mcp && { mcp }) },
          text: [
            'Tokens before the first task (estimate: 4 characters per token)',
            ...(lines.length > 0 ? lines : [paint.dim('  No instruction files or .agents/.claude directories.')]),
            ...mcpLine,
          ].join('\n'),
        }
      },
    },
    {
      name: 'hook',
      summary: 'Execute a deterministic AI-agent lifecycle hook (reads JSON on stdin, prints Antigravity or Claude Code decision JSON on stdout).',
      usage: 'fellow hook <pre-tool|stop|session-start> [--format auto|antigravity|claude] [--check [--limit <seconds>]]',
      options: [
        { name: 'format', type: 'string', description: 'Output format: auto (default), antigravity, or claude.' },
        { name: 'check', type: 'boolean', description: 'With `stop`: run the check of the project on what the session changed, tests included, write the Evidence Report of its task, and send the agent back while it does not pass.' },
        { name: 'limit', type: 'string', description: 'With `--check`: seconds it may take. Default: 240. Less than the `timeout` of the hook.' },
      ],
      async run(context) {
        const event = requireArg(context, 0, 'event (pre-tool, stop, session-start)')
        const rawFormat = String(context.flags.format ?? 'auto')
        if (!['auto', 'antigravity', 'claude'].includes(rawFormat)) {
          throw new UsageError(`Unknown hook format "${rawFormat}". Expected: auto, antigravity, or claude.`)
        }
        const format = rawFormat as HookFormat
        const payload = await readHookStdin()
        const claude = isClaudePayload(payload, format)
        if (event === 'pre-tool') {
          const out = formatPreToolHookOutput(evaluatePreToolHook(payload, context.root), claude)
          return { data: out, text: JSON.stringify(out) }
        }
        if (event === 'stop') {
          const limit = Number(context.flags.limit ?? 240)
          if (!(limit > 0)) throw new UsageError(`Invalid --limit "${context.flags.limit}": seconds, such as 240.`)
          const gate = context.flags.check ? { limit } : undefined
          const out = formatStopHookOutput(await evaluateStopHook(payload, context.root, deps.commands(), gate), claude)
          return { data: out, text: JSON.stringify(out) }
        }
        if (event === 'session-start') {
          const out = formatSessionStartHookOutput(evaluateSessionStartHook(payload, context.root), claude)
          return { data: out, text: JSON.stringify(out) }
        }
        throw new UsageError(`Unknown hook event "${event}". Expected: pre-tool, stop, or session-start.`)
      },
    },
    {
      name: 'simulate',
      summary: 'Simulate proposed file changes in an isolated overlay (validator, approvals, types, affected tests) without touching disk.',
      usage: 'fellow simulate (--file <path> [--content-file <src>] | --patch <json-file>) [--no-types]',
      options: [
        { name: 'file', type: 'string', description: 'Project-relative path to simulate (reads content from --content-file or stdin).' },
        { name: 'content-file', type: 'string', description: 'File holding the proposed content for --file.' },
        { name: 'patch', type: 'string', description: 'JSON file containing { "files": [{ "path": "...", "content": "..." }] }.' },
        { name: 'no-types', type: 'boolean', description: 'Skip type checking on the overlay.' },
      ],
      async run(context) {
        let proposed: SimulatedFile[] = []
        if (context.flags.patch) {
          const patchFile = resolve(context.root, String(context.flags.patch))
          if (!existsSync(patchFile)) throw new UsageError(`Patch file "${patchFile}" not found.`)
          const parsed = JSON.parse(readFileSync(patchFile, 'utf8')) as { files?: SimulatedFile[] }
          if (!Array.isArray(parsed.files)) throw new UsageError('Patch JSON must contain a `files` array of { path, content }.')
          proposed = parsed.files
        } else if (context.flags.file) {
          const path = String(context.flags.file)
          const content = context.flags['content-file']
            ? readFileSync(resolve(context.root, String(context.flags['content-file'])), 'utf8')
            : await new Response(Bun.stdin.stream()).text()
          proposed = [{ path, content }]
        } else {
          throw new UsageError('Pass --file <path> (with --content-file or stdin) or --patch <json-file>.')
        }
        const result = await simulateChanges(context.root, proposed, {
          typecheck: context.flags['no-types'] ? undefined : (overlayRoot) => deps.typecheck({ ...context, root: overlayRoot }),
        })
        const summary = [
          paint.bold(`Simulation: ${result.safe ? paint.green('safe') : paint.red('blocked')} (${result.durationMs} ms)`),
          `Files: ${result.files.join(', ')}`,
          ...(result.diagnostics.length ? [renderDiagnostics(result.diagnostics)] : [paint.green('No validator or type problems.')]),
          ...(result.approvals.length ? [`Approvals required: ${result.approvals.map((a) => `${a.action} (${a.target})`).join(', ')}`] : []),
          `Affected tests: ${result.affected.all ? 'all' : result.affected.files.length}`,
        ].join('\n')
        return {
          exitCode: result.safe ? EXIT.OK : EXIT.FAILED,
          data: result,
          diagnostics: result.diagnostics,
          text: summary,
        }
      },
    },
    {
      name: 'db:explain',
      summary: 'Run a strictly read-only EXPLAIN (FORMAT JSON) with RLS and non-LEAKPROOF function checks.',
      usage: 'fellow db:explain "<SELECT ...>" [--tenant <uuid>]',
      options: [
        { name: 'tenant', type: 'string', description: 'Tenant UUID to bind via app.tenant_id inside the read-only transaction.' },
      ],
      async run(context) {
        const query = context.args.join(' ').trim()
        if (!query) throw new UsageError('Provide a read-only SELECT, WITH, or TABLE query.')
        const tenantId = context.flags.tenant ? String(context.flags.tenant) : null
        try {
          const result = await explainQuery(query, { tenantId })
          const warningLines = result.warnings.map((w) => paint.yellow(`warning: ${w}`))
          return {
            data: result,
            text: [`EXPLAIN OK (${result.durationMs} ms, read-only${tenantId ? `, tenant ${tenantId}` : ''})`, ...warningLines, JSON.stringify(result.plan, null, 2)].join('\n'),
          }
        } catch (cause) {
          throw new UsageError(cause instanceof Error ? cause.message : String(cause))
        } finally {
          await closeDb()
        }
      },
    },
    {
      name: 'db:query',
      summary: 'Run a strictly read-only SQL query locally with forced LIMIT, typed-array normalization and redaction.',
      usage: 'fellow db:query "<SELECT ...>" [--tenant <uuid>] [--limit 50]',
      options: [
        { name: 'tenant', type: 'string', description: 'Tenant UUID to bind via app.tenant_id inside the read-only transaction.' },
        { name: 'limit', type: 'string', description: 'Maximum rows to return (1-200). Default: 50.' },
      ],
      async run(context) {
        const query = context.args.join(' ').trim()
        if (!query) throw new UsageError('Provide a read-only SELECT, WITH, or TABLE query.')
        const tenantId = context.flags.tenant ? String(context.flags.tenant) : null
        const limit = context.flags.limit ? Number(context.flags.limit) : 50
        try {
          const result = await queryReadOnly(query, { tenantId, limit })
          return {
            data: result,
            text: `${result.rowCount} row(s)${result.truncated ? ' (truncated)' : ''} in ${result.durationMs} ms (read-only${tenantId ? `, tenant ${tenantId}` : ''})\n${JSON.stringify(result.rows, null, 2)}`,
          }
        } catch (cause) {
          throw new UsageError(cause instanceof Error ? cause.message : String(cause))
        } finally {
          await closeDb()
        }
      },
    },
    {
      name: 'mcp',
      summary: 'Start the Model Context Protocol server (stdio) exposing scoped, logged Fellow tools and the skills as prompts.',
      usage: 'fellow mcp',
      async run(context) {
        await startMcpServer(context.root, deps.commands())
        return { exitCode: EXIT.OK }
      },
    },
  ]
}

