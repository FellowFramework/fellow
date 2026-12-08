import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { hasErrors, z, type Diagnostic } from '@fellowframework/core'
import { buildIntelligence, loadProject, validateProject, type Intelligence } from '@fellowframework/core/project'
import { requiredApprovals, type RequiredApproval } from './approvals'
import { buildItems, search, type SearchResult } from './search'
import { contractsOf, diffContracts, diffFiles, hashFiles, moduleOfFile, withoutIgnored, type ContractChange, type Contracts, type FileChanges, type FileHashes } from './snapshot'
import { fullName, runTests, type TestCase, type TestSummary } from './tests'

const KINDS = ['module', 'route', 'page', 'entity', 'event', 'permission', 'role', 'policy', 'notification', 'migration', 'service', 'component', 'job', 'workflow', 'config'] as const

export const taskPlanSchema = z.object({
  id: z.string(),
  request: z.string().min(1),
  requirements: z.array(z.object({ id: z.string().regex(/^R\d+$/), text: z.string() })).min(1, 'List at least one requirement.'),
  ambiguities: z
    .array(z.object({ question: z.string().min(1), resolution: z.string().nullable().default(null) }))
    .default([]),
  scope: z.object({
    /** Elements the task adds, modifies or removes. Ids follow the framework naming (`module.resource.action`). */
    items: z.array(z.object({ kind: z.enum(KINDS), id: z.string().min(1), change: z.enum(['add', 'modify', 'remove']), note: z.string().optional() })).default([]),
    /** Files outside the listed modules that the task is expected to touch. */
    files: z.array(z.string()).default([]),
  }),
  steps: z.array(z.object({ description: z.string().min(1), command: z.string().optional() })).default([]),
  risks: z.array(z.object({ description: z.string().min(1), mitigation: z.string().optional() })).default([]),
  acceptance: z
    .array(
      z.object({
        id: z.string().regex(/^A\d+$/),
        criterion: z.string(),
        requirements: z.array(z.string()).min(1),
        /** Test names (substring of "suite > name") or test files that prove the criterion. */
        verifiedBy: z.array(z.string()).default([]),
      }),
    )
    .min(1, 'List at least one acceptance criterion.'),
})

export type TaskPlan = z.infer<typeof taskPlanSchema>

interface Baseline {
  createdAt: string
  files: FileHashes
  contracts: Contracts | null
}

const tasksDir = (root: string) => join(root, '.fellow', 'tasks')
const taskDir = (root: string, id: string) => join(tasksDir(root), id)

export function listTasks(root: string): string[] {
  return existsSync(tasksDir(root)) ? readdirSync(tasksDir(root)).filter((name) => existsSync(join(tasksDir(root), name, 'plan.json'))).sort() : []
}

/**
 * The highest task number in use plus one, counting every numbered directory (a task directory left without a plan
 * included). Counting tasks instead reused a number whenever one was missing, such as a task deleted or only present
 * on another branch.
 */
export function nextTaskNumber(root: string): number {
  if (!existsSync(tasksDir(root))) return 1
  const numbers = readdirSync(tasksDir(root)).map((name) => /^(\d+)-/.exec(name)?.[1]).filter((digits) => digits !== undefined).map(Number)
  return Math.max(0, ...numbers) + 1
}

function slug(text: string): string {
  return text
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .split('-')
    .slice(0, 6)
    .join('-')
}

export function resolveTask(root: string, id: string): string {
  const tasks = listTasks(root)
  const found = tasks.find((task) => task === id) ?? tasks.filter((task) => task.startsWith(`${id}-`) || task.startsWith(id))[0]
  if (!found) throw new Error(`Unknown task "${id}". Known tasks: ${tasks.join(', ') || '(none)'}`)
  return found
}

export function readPlan(root: string, id: string): unknown {
  return JSON.parse(readFileSync(join(taskDir(root, id), 'plan.json'), 'utf8'))
}

/**
 * Starts a task: records a baseline of files and contracts, and writes a plan skeleton with the
 * context relevant to the request. The agent completes the plan before changing code.
 */
export async function createTask(root: string, request: string): Promise<{ id: string; planFile: string; context: SearchResult[] }> {
  const number = String(nextTaskNumber(root)).padStart(4, '0')
  const id = `${number}-${slug(request) || 'task'}`
  const dir = taskDir(root, id)
  mkdirSync(dir, { recursive: true })
  const project = await loadProject(root)
  const intel = buildIntelligence(project)
  const context = search(buildItems(root, intel), request, 12)
  const baseline: Baseline = { createdAt: new Date().toISOString(), files: hashFiles(root), contracts: await contractsOf(root) }
  writeFileSync(join(dir, 'baseline.json'), `${JSON.stringify(baseline)}\n`)
  const skeleton = {
    id,
    request,
    requirements: [{ id: 'R1', text: '' }],
    ambiguities: [],
    scope: {
      items: [],
      files: [],
    },
    steps: [],
    risks: [],
    acceptance: [{ id: 'A1', criterion: '', requirements: ['R1'], verifiedBy: [] }],
    $context: {
      note: 'Generated by `fellow task:new`: the elements most relevant to the request. Not part of the plan; read them before planning.',
      modules: intel.modules.map((module) => module.id),
      results: context.map(({ kind, name, file, line, summary }) => ({ kind, name, file: line ? `${file}:${line}` : file, summary })),
    },
  }
  const planFile = join(dir, 'plan.json')
  writeFileSync(planFile, `${JSON.stringify(skeleton, null, 2)}\n`)
  return { id, planFile: planFile.slice(root.length + 1), context }
}

function existing(intel: Intelligence): Record<string, Set<string>> {
  const sets: Record<string, Set<string>> = Object.fromEntries(KINDS.map((kind) => [kind, new Set<string>()]))
  for (const module of intel.modules) {
    sets.module!.add(module.id)
    for (const route of module.routes) sets.route!.add(route.id)
    for (const page of module.pages) sets.page!.add(page.id), sets.component!.add(page.component)
    for (const entity of module.entities) sets.entity!.add(entity.name)
    for (const event of module.events) sets.event!.add(event.name)
    for (const permission of Object.keys(module.permissions)) sets.permission!.add(permission)
    for (const role of Object.keys(module.roles)) sets.role!.add(role)
    for (const policy of module.policies) sets.policy!.add(policy.name)
    for (const notification of module.notifications) sets.notification!.add(notification.name)
    for (const migration of module.migrations) sets.migration!.add(migration.file), sets.migration!.add(migration.name)
    for (const service of module.services) for (const name of service.exports) sets.service!.add(name), sets.service!.add(`${module.id}.${name}`)
    if (module.config) sets.config!.add(module.id)
  }
  return sets
}

export interface PlanCheck {
  valid: boolean
  plan: TaskPlan | null
  diagnostics: Diagnostic[]
  predictedApprovals: { action: string; why: string }[]
}

/** Validates a plan: structure, completeness, traceability and consistency with the project. */
export async function checkPlan(root: string, id: string): Promise<PlanCheck> {
  const file = `.fellow/tasks/${id}/plan.json`
  const diagnostics: Diagnostic[] = []
  const issue = (code: string, message: string, suggestion: string, severity: Diagnostic['severity'] = 'error') =>
    diagnostics.push({ id: code, severity, rule: 'task-plan', file, message, suggestion })
  const parsed = taskPlanSchema.safeParse(readPlan(root, id))
  if (!parsed.success) {
    for (const problem of parsed.error.issues) issue('FW-TASK-001', `${problem.path.join('.') || 'plan'}: ${problem.message}`, 'Fix the plan so it matches the task plan schema (`fellow docs agents`).')
    return { valid: false, plan: null, diagnostics, predictedApprovals: [] }
  }
  const plan = parsed.data
  for (const requirement of plan.requirements) if (!requirement.text.trim()) issue('FW-TASK-001', `Requirement ${requirement.id} is empty.`, 'Describe the requirement.')
  for (const ambiguity of plan.ambiguities) {
    if (!ambiguity.resolution?.trim()) issue('FW-TASK-002', `Unresolved ambiguity: ${ambiguity.question}`, 'Ask the requester and record the answer in `resolution` before changing code.')
  }
  const requirementIds = new Set(plan.requirements.map((requirement) => requirement.id))
  const covered = new Set(plan.acceptance.flatMap((criterion) => criterion.requirements))
  for (const requirement of plan.requirements) if (!covered.has(requirement.id)) issue('FW-TASK-003', `Requirement ${requirement.id} has no acceptance criterion.`, 'Add an acceptance criterion that references it.')
  for (const criterion of plan.acceptance) {
    if (!criterion.criterion.trim()) issue('FW-TASK-001', `Acceptance criterion ${criterion.id} is empty.`, 'Describe the observable behaviour.')
    for (const reference of criterion.requirements) if (!requirementIds.has(reference)) issue('FW-TASK-001', `Acceptance criterion ${criterion.id} references unknown requirement ${reference}.`, 'Reference an existing requirement id.')
    if (criterion.verifiedBy.length === 0) issue('FW-TASK-004', `Acceptance criterion ${criterion.id} names no test that verifies it.`, 'List the test names or test files that will prove it in `verifiedBy`.')
  }
  const project = await loadProject(root)
  const intel = buildIntelligence(project)
  const known = existing(intel)
  const plannedModules = new Set(plan.scope.items.filter((item) => item.kind === 'module' && item.change === 'add').map((item) => item.id))
  for (const item of plan.scope.items) {
    const exists = known[item.kind]!.has(item.id)
    if (item.change !== 'add' && !exists && !['job', 'workflow'].includes(item.kind)) {
      issue('FW-TASK-005', `${item.kind} "${item.id}" is planned to be ${item.change === 'modify' ? 'modified' : 'removed'} but does not exist.`, `Check the id with \`fellow intel\` or \`fellow context ${item.id}\`.`)
    }
    if (item.change === 'add' && exists) issue('FW-TASK-005', `${item.kind} "${item.id}" already exists.`, 'Plan it as `modify`, or choose another id.', 'warning')
    if (item.kind !== 'module' && item.kind !== 'migration' && item.kind !== 'service') {
      const module = item.id.split(/[./]/)[0]!
      if (!known.module!.has(module) && !plannedModules.has(module)) issue('FW-TASK-006', `${item.kind} "${item.id}" belongs to module "${module}", which neither exists nor is planned.`, `Add { "kind": "module", "id": "${module}", "change": "add" } or fix the id.`)
    }
  }
  const predictedApprovals: PlanCheck['predictedApprovals'] = []
  const destructive = plan.scope.items.filter((item) => item.change === 'remove' && ['entity', 'migration', 'module'].includes(item.kind))
  if (destructive.length > 0) predictedApprovals.push({ action: 'migration.destructive', why: `Removes ${destructive.map((item) => `${item.kind} ${item.id}`).join(', ')}` })
  const auth = plan.scope.items.filter((item) => item.kind === 'role' || (item.kind === 'permission' && item.change !== 'add') || ((item.kind === 'route' || item.kind === 'page') && item.change !== 'add'))
  if (auth.length > 0 || plan.scope.items.some((item) => item.id.startsWith('accounts.'))) predictedApprovals.push({ action: 'auth.change', why: 'Changes roles, permissions, existing access rules or the accounts module.' })
  return { valid: !hasErrors(diagnostics), plan, diagnostics, predictedApprovals }
}

export interface Evidence {
  task: string
  request: string
  generatedAt: string
  status: 'complete' | 'incomplete' | 'awaiting-approval'
  reasons: string[]
  requirements: { id: string; text: string; met: boolean }[]
  acceptance: { id: string; criterion: string; status: 'verified' | 'failed' | 'unverified'; tests: string[] }[]
  files: FileChanges
  outOfScope: string[]
  contracts: ContractChange[]
  migrations: { file: string; destructive: boolean }[]
  checks: { architecture: { errors: number; warnings: number }; types: { errors: number } | null; plan: { valid: boolean } }
  tests: Omit<TestSummary, 'cases'> | null
  risks: { description: string; mitigation?: string; source: 'plan' | 'detected' }[]
  approvals: RequiredApproval[]
  notVerified: string[]
  diagnostics: Diagnostic[]
}

function testsMatching(cases: TestCase[], expression: string): TestCase[] {
  return cases.filter((test) => test.file === expression || test.file.endsWith(`/${expression}`) || fullName(test).includes(expression))
}

/**
 * Builds the Evidence Report from what can be verified: the diff against the task baseline, the
 * contract surface, the validator, the type checker and the tests. A task is complete only when every
 * acceptance criterion is proven by a passing test and every required approval is recorded.
 */
export async function buildEvidence(
  root: string,
  id: string,
  options: { tests?: boolean; typecheck?: (root: string) => Promise<Diagnostic[]> } = {},
): Promise<Evidence> {
  const planCheck = await checkPlan(root, id)
  const raw = readPlan(root, id) as Partial<TaskPlan>
  const plan = planCheck.plan
  const baselineFile = join(taskDir(root, id), 'baseline.json')
  const baseline: Baseline = existsSync(baselineFile) ? JSON.parse(readFileSync(baselineFile, 'utf8')) : { createdAt: '', files: {}, contracts: null }
  const files = diffFiles(withoutIgnored(root, baseline.files), hashFiles(root))
  const contracts = diffContracts(baseline.contracts, await contractsOf(root))

  const project = await loadProject(root)
  const architecture = [...project.diagnostics, ...validateProject(project)]
  const types = options.typecheck ? await options.typecheck(root) : null
  const testRun = options.tests === false ? null : await runTests(root, { cases: true })

  const scopeModules = new Set((plan?.scope.items ?? []).map((item) => (item.kind === 'module' ? item.id : item.id.split(/[./]/)[0]!)))
  const allowedFiles = new Set(plan?.scope.files ?? [])
  const changed = [...files.created, ...files.modified, ...files.deleted]
  const outOfScope = changed.filter((path) => {
    const module = moduleOfFile(path)
    if (allowedFiles.has(path) || path === 'src/fellow.gen.ts') return false
    return module ? !scopeModules.has(module) : true
  })

  const cases = testRun?.summary.cases ?? []
  const acceptance = (plan?.acceptance ?? raw.acceptance ?? []).map((criterion) => {
    const matches = (criterion.verifiedBy ?? []).map((expression) => ({ expression, tests: testsMatching(cases, expression) }))
    const failed = matches.some((match) => match.tests.some((test) => test.status === 'fail'))
    const verified = matches.length > 0 && matches.every((match) => match.tests.length > 0 && match.tests.every((test) => test.status === 'pass'))
    return {
      id: criterion.id,
      criterion: criterion.criterion,
      status: (failed ? 'failed' : verified ? 'verified' : 'unverified') as 'verified' | 'failed' | 'unverified',
      tests: matches.flatMap((match) => match.tests.map(fullName)),
    }
  })
  const requirements = (plan?.requirements ?? []).map((requirement) => {
    const criteria = acceptance.filter((criterion) => (plan?.acceptance.find((entry) => entry.id === criterion.id)?.requirements ?? []).includes(requirement.id))
    return { id: requirement.id, text: requirement.text, met: criteria.length > 0 && criteria.every((criterion) => criterion.status === 'verified') }
  })
  const migrations = project.modules.flatMap((module) => module.migrations).filter((migration) => files.created.includes(migration.file) || files.modified.includes(migration.file)).map((migration) => ({ file: migration.file, destructive: migration.analysis.destructive.length > 0 }))
  const approvals = requiredApprovals(root, id, files, contracts)

  const risks: Evidence['risks'] = [...(plan?.risks ?? []).map((risk) => ({ ...risk, source: 'plan' as const }))]
  for (const migration of migrations) if (migration.destructive) risks.push({ description: `Destructive migration ${migration.file}`, mitigation: 'Back up the affected tables; requires approval.', source: 'detected' })
  for (const path of files.modified.filter((file) => /\/migrations\//.test(file))) risks.push({ description: `Existing migration modified: ${path}. Applied migrations are immutable.`, source: 'detected' })
  if (outOfScope.length > 0) risks.push({ description: `Changes outside the planned scope: ${outOfScope.slice(0, 5).join(', ')}${outOfScope.length > 5 ? '…' : ''}`, source: 'detected' })

  const architectureErrors = architecture.filter((d) => d.severity === 'error').length
  const typeErrors = types?.filter((d) => d.severity === 'error').length ?? 0
  const notVerified: string[] = [
    ...acceptance.filter((criterion) => criterion.status === 'unverified').map((criterion) => `${criterion.id}: ${criterion.criterion || '(empty)'} — no passing test matched ${JSON.stringify((plan?.acceptance.find((entry) => entry.id === criterion.id)?.verifiedBy) ?? [])}`),
    ...(testRun === null ? ['Tests were not run (--no-tests).'] : testRun.summary.category === 'environment' ? ['Tests could not run: environment not ready.'] : []),
    ...(types === null ? ['Type checking was not run.'] : []),
    'Behaviour in a browser and against production infrastructure is not covered by this report.',
  ]
  const reasons: string[] = []
  if (!planCheck.valid) reasons.push('The task plan is invalid or incomplete.')
  if (architectureErrors > 0) reasons.push(`${architectureErrors} architecture error(s).`)
  if (typeErrors > 0) reasons.push(`${typeErrors} type error(s).`)
  if (testRun && testRun.summary.category !== 'pass') reasons.push(`Tests: ${testRun.summary.category} (${testRun.summary.failures} failure(s)).`)
  if (!testRun) reasons.push('Tests were not run.')
  const unproven = acceptance.filter((criterion) => criterion.status !== 'verified')
  if (unproven.length > 0) reasons.push(`${unproven.length} acceptance criterion(s) not proven by passing tests.`)
  const pending = approvals.filter((approval) => !approval.approved)
  const status: Evidence['status'] = reasons.length > 0 ? 'incomplete' : pending.length > 0 ? 'awaiting-approval' : 'complete'
  if (pending.length > 0) reasons.push(`${pending.length} human approval(s) pending: ${pending.map((approval) => approval.action).join(', ')}.`)

  const { cases: _, ...tests } = testRun?.summary ?? ({} as TestSummary)
  return {
    task: id,
    request: plan?.request ?? raw.request ?? '',
    generatedAt: new Date().toISOString(),
    status,
    reasons,
    requirements,
    acceptance,
    files,
    outOfScope,
    contracts,
    migrations,
    checks: { architecture: { errors: architectureErrors, warnings: architecture.length - architectureErrors }, types: types ? { errors: typeErrors } : null, plan: { valid: planCheck.valid } },
    tests: testRun ? tests : null,
    risks,
    approvals,
    notVerified,
    diagnostics: [...planCheck.diagnostics, ...architecture, ...(types ?? []), ...(testRun?.diagnostics ?? [])],
  }
}

export function renderEvidence(evidence: Evidence): string {
  const mark = (ok: boolean) => (ok ? '✅' : '❌')
  const list = (items: string[]) => (items.length ? items.map((item) => `- ${item}`).join('\n') : '- (none)')
  return `# Evidence Report — ${evidence.task}

**Status:** ${evidence.status}${evidence.reasons.length ? `\n\n${list(evidence.reasons)}` : ''}

> ${evidence.request}

## Requirements
${evidence.requirements.map((requirement) => `- ${mark(requirement.met)} **${requirement.id}** ${requirement.text}`).join('\n') || '- (none)'}

## Acceptance criteria
${evidence.acceptance.map((criterion) => `- ${criterion.status === 'verified' ? '✅' : criterion.status === 'failed' ? '❌' : '⚠️'} **${criterion.id}** ${criterion.criterion} — ${criterion.status}${criterion.tests.length ? `\n${criterion.tests.map((test) => `  - \`${test}\``).join('\n')}` : ''}`).join('\n') || '- (none)'}

## Files
Created:
${list(evidence.files.created.map((file) => `\`${file}\``))}

Modified:
${list(evidence.files.modified.map((file) => `\`${file}\``))}

Deleted:
${list(evidence.files.deleted.map((file) => `\`${file}\``))}

Outside the planned scope:
${list(evidence.outOfScope.map((file) => `\`${file}\``))}

## Contracts
${list(evidence.contracts.map((change) => `${change.change} ${change.kind} \`${change.id}\``))}

## Migrations
${list(evidence.migrations.map((migration) => `\`${migration.file}\`${migration.destructive ? ' — **destructive**' : ''}`))}

## Verification
- ${mark(evidence.checks.plan.valid)} Task plan
- ${mark(evidence.checks.architecture.errors === 0)} Architecture: ${evidence.checks.architecture.errors} error(s), ${evidence.checks.architecture.warnings} warning(s)
- ${evidence.checks.types ? `${mark(evidence.checks.types.errors === 0)} Types: ${evidence.checks.types.errors} error(s)` : '⚠️ Types: not checked'}
- ${evidence.tests ? `${mark(evidence.tests.category === 'pass')} Tests: ${evidence.tests.tests - evidence.tests.failures}/${evidence.tests.tests} passed (${evidence.tests.category})` : '⚠️ Tests: not run'}

## Risks
${list(evidence.risks.map((risk) => `${risk.description}${risk.mitigation ? ` — mitigation: ${risk.mitigation}` : ''} _(${risk.source})_`))}

## Approvals
${list(evidence.approvals.map((approval) => `${approval.approved ? `✅ approved by ${approval.approvedBy}` : '⏳ pending'}: **${approval.action}** on \`${approval.target}\` — ${approval.why}. ${approval.approved ? '' : `A human runs \`fellow approve ${approval.action} ${approval.target}\`.`}`))}

## Not verified
${list(evidence.notVerified)}
`
}

export function writeEvidence(root: string, evidence: Evidence): { json: string; markdown: string } {
  const dir = taskDir(root, evidence.task)
  writeFileSync(join(dir, 'evidence.json'), `${JSON.stringify(evidence, null, 2)}\n`)
  writeFileSync(join(dir, 'evidence.md'), renderEvidence(evidence))
  return { json: `.fellow/tasks/${evidence.task}/evidence.json`, markdown: `.fellow/tasks/${evidence.task}/evidence.md` }
}
