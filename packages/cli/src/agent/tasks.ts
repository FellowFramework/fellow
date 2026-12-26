import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { hasErrors, z, type Diagnostic } from '@fellowframework/core'
import { buildIntelligence, isPage, loadProject, type Intelligence, type Project, type SystemReport } from '@fellowframework/core/project'
import type { ProjectReading } from '../commands'
import { assertIdentifier } from '../names'
import { UsageError } from '../runtime'
import { accessRequired, accessState } from './access'
import type { Allowed } from './allow'
import { hashDefineAppKeys, requiredApprovals, type RequiredApproval } from './approvals'
import { search } from './rank'
import { buildItems, type SearchResult } from './search'
import { compactContracts, contractsOf, diffContracts, diffFiles, hashFiles, moduleOfFile, withoutIgnored, type ContractChange, type Contracts, type FileChanges, type FileHashes } from './snapshot'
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

/**
 * What `task:new` records in `baseline.json`: a hash per project file and a digest per contract (route, page, entity,
 * permission...), the state `task:check` and `task:evidence` compare against. Machine data, kept small (about 20 KB
 * for a project of 300 files) because it is versioned with the task.
 */
interface Baseline {
  $note?: string
  createdAt: string
  files: FileHashes
  contracts: Contracts | null
  appKeys?: Record<string, string> | null
}

const BASELINE_NOTE = 'Written by `fellow task:new`: hashes of the files and contract digests at the start of the task, for task:check and task:evidence. Not meant to be read; see plan.json and evidence.md.'

function readBaseline(root: string, id: string): Baseline | null {
  const file = join(taskDir(root, id), 'baseline.json')
  return existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as Baseline) : null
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
  const exact = tasks.find((task) => task === id)
  if (exact) return exact
  const candidates = [id, ...(/^\d+$/.test(id) && id.length < 4 ? [id.padStart(4, '0')] : [])]
  for (const prefix of candidates) {
    const dashed = tasks.filter((task) => task.startsWith(`${prefix}-`))
    if (dashed.length === 1) return dashed[0]!
    if (dashed.length > 1) throw new UsageError(`Ambiguous task "${id}". Matches: ${dashed.join(', ')}.`)
  }
  const prefixed = tasks.filter((task) => task.startsWith(id))
  if (prefixed.length === 1) return prefixed[0]!
  if (prefixed.length > 1) throw new UsageError(`Ambiguous task "${id}". Matches: ${prefixed.join(', ')}.`)
  throw new UsageError(`Unknown task "${id}". Known tasks: ${tasks.join(', ') || '(none)'}`)
}

export function readPlan(root: string, id: string): unknown {
  return JSON.parse(readFileSync(join(taskDir(root, id), 'plan.json'), 'utf8'))
}

/**
 * Starts a task: records a baseline of files and contracts, and writes a plan skeleton with the
 * context relevant to the request. The agent completes the plan before changing code.
 */
export interface QuickPlan {
  /** Tests that will prove the change: names as the report shows them ("suite > name", or part of it), test files, or test directories. */
  tests: string[]
  /** Modules the change stays in; each must exist. */
  modules: string[]
  /** Modules the change creates. */
  newModules?: string[]
  /** Files or directory prefixes outside modules included in the planned scope (e.g. `package.json`, `bun.lock`, `.agents/skills/`). */
  files?: string[]
}

export async function createTask(root: string, request: string, quick?: QuickPlan): Promise<{ id: string; planFile: string; context: SearchResult[]; complete: boolean }> {
  const number = String(nextTaskNumber(root)).padStart(4, '0')
  const id = `${number}-${slug(request) || 'task'}`
  const dir = taskDir(root, id)
  const project = await loadProject(root)
  const intel = buildIntelligence(project)
  if (quick) {
    const known = new Set(intel.modules.map((module) => module.id))
    const unknown = quick.modules.filter((module) => !known.has(module))
    if (unknown.length > 0) {
      throw new TaskInputError(`Unknown module(s): ${unknown.join(', ')}. Modules: ${[...known].join(', ') || '(none)'}. When this change creates it, say so: ${unknown.map((module) => `--new-module ${module}`).join(' ')}.`)
    }
    const there = (quick.newModules ?? []).filter((module) => known.has(module))
    if (there.length > 0) throw new TaskInputError(`${there.join(', ')}: this module is there already. Pass it with --module.`)
    for (const module of quick.newModules ?? []) assertIdentifier(module, 'Module')
    const files = quick.tests.filter((test) => isNonTestFile(root, test))
    if (files.length > 0) throw new TaskInputError(`${files.join(', ')}: not a test file \`fellow test\` runs. ${NON_TEST_FILE_HINT}`)
  }
  const context = search(buildItems(root, intel), request, 12)
  mkdirSync(dir, { recursive: true })
  const baseline: Baseline = {
    $note: BASELINE_NOTE,
    createdAt: new Date().toISOString(),
    files: hashFiles(root),
    contracts: compactContracts(await contractsOf(root)),
    appKeys: hashDefineAppKeys(root),
  }
  writeFileSync(join(dir, 'baseline.json'), `${JSON.stringify(baseline)}\n`)
  // A quick plan (task:new --test ... --module ...) is complete from the start: the request is the requirement and
  // the acceptance criterion, the tests prove it and the modules bound the scope. The evidence is built as for any task.
  const skeleton = {
    id,
    request,
    requirements: [{ id: 'R1', text: quick ? request : '' }],
    ambiguities: [],
    scope: {
      items: [
        ...(quick?.modules ?? []).map((module) => ({ kind: 'module' as const, id: module, change: 'modify' as const })),
        ...(quick?.newModules ?? []).map((module) => ({ kind: 'module' as const, id: module, change: 'add' as const })),
      ],
      files: quick?.files ?? [],
    },
    steps: [],
    risks: [],
    acceptance: [{ id: 'A1', criterion: quick ? request : '', requirements: ['R1'], verifiedBy: quick ? quick.tests : [] }],
    $context: {
      note: 'Generated by `fellow task:new`: the elements most relevant to the request. Not part of the plan; read them before planning.',
      modules: intel.modules.map((module) => module.id),
      results: context.map(({ kind, name, file, line, summary }) => ({ kind, name, file: line ? `${file}:${line}` : file, summary })),
    },
  }
  const planFile = join(dir, 'plan.json')
  writeFileSync(planFile, `${JSON.stringify(skeleton, null, 2)}\n`)
  return { id, planFile: planFile.slice(root.length + 1), context, complete: !!quick }
}

/** Invalid `task:new` input, raised before anything is written. */
export class TaskInputError extends Error {}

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

const CONTRACT_KINDS: Partial<Record<(typeof KINDS)[number], string>> = { module: 'module', route: 'route', page: 'page', entity: 'entity', event: 'event', permission: 'permission', role: 'role', policy: 'policy', notification: 'notification' }

/**
 * Whether a planned element existed when the task started, read from its baseline: contract kinds by id, the rest by
 * the file that defines them (unchanged since the baseline: it existed; absent from it: it did not). `undefined` when
 * the baseline cannot tell, such as a service whose file changed. Without it, `task:check` run after the generators
 * took what the task itself added for something that was already there (FW-TASK-005).
 */
function startState(root: string, baseline: Baseline, intel: Intelligence): (kind: (typeof KINDS)[number], id: string) => boolean | undefined {
  let now: FileHashes | null = null
  const current = () => (now ??= hashFiles(root))
  const byFile = (file: string | undefined, dirs: string[]): boolean | undefined => {
    if (file) {
      if (!(file in baseline.files)) return false
      return baseline.files[file] === current()[file] ? true : undefined
    }
    // Not defined now: it existed at the start only if a file where it could live was changed or deleted since.
    const touched = Object.keys(baseline.files).some((path) => dirs.some((dir) => path.startsWith(dir)) && baseline.files[path] !== current()[path])
    return touched ? undefined : false
  }
  return (kind, id) => {
    const contractKind = CONTRACT_KINDS[kind]
    if (contractKind) {
      if (!baseline.contracts) return undefined
      const ids = Object.keys(baseline.contracts[contractKind] ?? {})
      return kind === 'event' ? ids.some((key) => key.replace(/@\d+$/, '') === id) : ids.includes(id)
    }
    const module = id.split(/[./]/)[0]!
    const owner = intel.modules.find((entry) => entry.id === module)
    switch (kind) {
      case 'migration': {
        const found = intel.modules.flatMap((entry) => entry.migrations).find((migration) => migration.file === id || migration.name === id)
        return byFile(found?.file, owner ? [`${owner.dir}/migrations/`] : intel.modules.map((entry) => `${entry.dir}/migrations/`))
      }
      case 'service': {
        const name = id.includes('.') ? id.slice(id.indexOf('.') + 1) : id
        const found = intel.modules.flatMap((entry) => entry.services).find((service) => service.exports.includes(name) && (!id.includes('.') || service.file.startsWith(`modules/${module}/`)))
        return byFile(found?.file, owner ? [`${owner.dir}/services/`] : intel.modules.map((entry) => `${entry.dir}/services/`))
      }
      case 'component': {
        const found = intel.modules.flatMap((entry) => entry.pages).find((page) => page.component === id)
        return byFile(found?.componentFile, owner ? [`${owner.dir}/pages/`] : [])
      }
      case 'config':
        return byFile(owner?.config?.file, [`modules/${id}/config.ts`])
      default:
        return undefined
    }
  }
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
    for (const expression of criterion.verifiedBy) {
      if (isNonTestFile(root, expression)) {
        issue('FW-TASK-007', `Acceptance criterion ${criterion.id}: verifiedBy "${expression}" is a file that \`fellow test\` does not run, so task:evidence will count the criterion as not proven.`, NON_TEST_FILE_HINT, 'warning')
      }
    }
  }
  const project = await loadProject(root)
  const intel = buildIntelligence(project)
  const known = existing(intel)
  const baseline = readBaseline(root, id)
  // Judge against the project as it was when the task started: the plan describes changes from there, and
  // task:check also runs after the generators and edits that carry the plan out.
  const atStart = baseline ? startState(root, baseline, intel) : null
  const plannedModules = new Set(plan.scope.items.filter((item) => item.kind === 'module' && item.change === 'add').map((item) => item.id))
  for (const item of plan.scope.items) {
    const exists = known[item.kind]!.has(item.id)
    const existed = atStart ? atStart(item.kind, item.id) : exists
    if (item.change !== 'add' && !exists && existed === false && !['job', 'workflow'].includes(item.kind)) {
      issue('FW-TASK-005', `${item.kind} "${item.id}" is planned to be ${item.change === 'modify' ? 'modified' : 'removed'} but does not exist.`, `Check the id with \`fellow intel\` or \`fellow context ${item.id}\`.`)
    }
    if (item.change === 'add' && existed === true) issue('FW-TASK-005', `${item.kind} "${item.id}" already existed when the task started.`, 'Plan it as `modify`, or choose another id.', 'warning')
    if (item.kind !== 'module' && item.kind !== 'migration' && item.kind !== 'service') {
      const module = item.id.split(/[./]/)[0]!
      if (!known.module!.has(module) && !plannedModules.has(module)) issue('FW-TASK-006', `${item.kind} "${item.id}" belongs to module "${module}", which neither exists nor is planned.`, `Add { "kind": "module", "id": "${module}", "change": "add" } or fix the id.`)
    }
  }
  const predictedApprovals: PlanCheck['predictedApprovals'] = []
  const destructive = plan.scope.items.filter((item) => item.change === 'remove' && ['entity', 'migration', 'module'].includes(item.kind))
  if (destructive.length > 0) predictedApprovals.push({ action: 'migration.destructive', why: `Removes ${destructive.map((item) => `${item.kind} ${item.id}`).join(', ')}` })
  const AUTH_NOTE = /\b(access|auth|permission|role|policy|tenant|session|token|credential|signature|api[\s_-]?key|owner)\b/i
  const auth = plan.scope.items.filter(
    (item) =>
      item.kind === 'role' ||
      item.kind === 'policy' ||
      (item.kind === 'permission' && item.change !== 'add') ||
      ((item.kind === 'route' || item.kind === 'page') &&
        (item.change === 'remove' || (item.change === 'modify' && Boolean(item.note && AUTH_NOTE.test(item.note))))),
  )
  const authScopeFiles = plan.scope.files.filter(
    (path) => path === 'app.ts' || /^modules\/accounts\/|(^|\/)policies\/|(^|\/)(auth|session|policies?)[^/]*\.ts$/.test(path),
  )
  if (auth.length > 0 || authScopeFiles.length > 0 || plan.scope.items.some((item) => item.id.startsWith('accounts.'))) {
    predictedApprovals.push({ action: 'auth.change', why: 'Changes roles, policies, permissions, existing access rules or authentication files.' })
  }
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
  /** What `fellow check` read as a system. */
  system: Pick<SystemReport, 'queries' | 'withoutTenant' | 'waiting' | 'notVerified'>
  /** Warnings that a comment answers in the files of the task, with the reason written there. */
  allowed: Allowed[]
  tests: Omit<TestSummary, 'cases'> | null
  risks: { description: string; mitigation?: string; source: 'plan' | 'detected' }[]
  approvals: RequiredApproval[]
  notVerified: string[]
  diagnostics: Diagnostic[]
}

/** Files bun's test runner picks up: `*.test.*`, `*_test.*`, `*.spec.*`, `*_spec.*`. */
const TEST_FILE = /[._](test|spec)\.(ts|tsx|js|jsx|mjs|cjs|mts|cts)$/
const NON_TEST_FILE_HINT = 'Name a test instead, as it appears in the report ("suite > name", or part of it), a test file (modules/<module>/tests/<name>.test.ts), or a directory containing test files (modules/<module>/tests). A script run by hand (qa/*.mjs, a curl) is not evidence task:evidence can check.'

/** Whether a folder has a test that `bun test` finds. */
export function directoryHasTests(dir: string): boolean {
  try {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isFile() && TEST_FILE.test(entry.name)) return true
      if (entry.isDirectory() && entry.name !== 'node_modules' && !entry.name.startsWith('.') && directoryHasTests(join(dir, entry.name))) return true
    }
  } catch {
    return false
  }
  return false
}

/**
 * A `verifiedBy` entry that points to an existing non-test file or a directory with no tests bun will run.
 * Non-existent strings are allowed because test names often contain dots and slashes (`records.documents.create`, `GET /api/...`).
 */
function isNonTestFile(root: string, expression: string): boolean {
  if (TEST_FILE.test(expression)) return false
  const clean = expression.replace(/\/+$/, '')
  if (!clean) return false
  try {
    const abs = join(root, clean)
    const stats = statSync(abs)
    if (stats.isFile()) return true
    if (stats.isDirectory()) return !directoryHasTests(abs)
    return false
  } catch {
    return false
  }
}

function testsMatching(cases: TestCase[], expression: string): TestCase[] {
  const clean = expression.replace(/\/+$/, '')
  return cases.filter(
    (test) =>
      test.file === clean ||
      (clean.length > 0 && test.file.startsWith(`${clean}/`)) ||
      test.file.endsWith(`/${clean}`) ||
      fullName(test).includes(expression),
  )
}

/**
 * Builds the Evidence Report from what can be verified: the diff against the task baseline, the
 * contract surface, the validator, the type checker and the tests. A task is complete only when every
 * acceptance criterion is proven by a passing test and every required approval is recorded.
 */
export async function buildEvidence(
  root: string,
  id: string,
  options: { tests: boolean; types: boolean; read: (project: Project) => Promise<ProjectReading> },
): Promise<Evidence> {
  const planCheck = await checkPlan(root, id)
  const raw = readPlan(root, id) as Partial<TaskPlan>
  const plan = planCheck.plan
  const baseline: Baseline = readBaseline(root, id) ?? { createdAt: '', files: {}, contracts: null }
  const files = diffFiles(withoutIgnored(root, baseline.files), hashFiles(root))
  const contracts = diffContracts(baseline.contracts, await contractsOf(root))

  const project = await loadProject(root)
  const { system, allowed, ...read } = await options.read(project)
  const types = options.types ? read.types : null
  const architecture = read.diagnostics.filter((item) => !read.types.includes(item))
  const testRun = options.tests ? await runTests(root, { cases: true }) : null

  const scopeModules = new Set((plan?.scope.items ?? []).map((item) => (item.kind === 'module' ? item.id : item.id.split(/[./]/)[0]!)))
  const allowedFiles = (plan?.scope.files ?? []).map((entry) => entry.replace(/^\.\//, ''))
  const isAllowedFile = (path: string) =>
    allowedFiles.some((allowed) => {
      const clean = allowed.replace(/\/+$/, '')
      return path === clean || (clean.length > 0 && path.startsWith(`${clean}/`))
    })
  const changed = [...files.created, ...files.modified, ...files.deleted]
  const outOfScope = changed.filter((path) => {
    const module = moduleOfFile(path)
    if (isAllowedFile(path) || path === 'src/fellow.gen.ts') return false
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
  const approvals = requiredApprovals(root, id, files, contracts, { baselineAppKeys: baseline.appKeys, access: accessRequired(accessState(project), baseline.createdAt) })

  const risks: Evidence['risks'] = [...(plan?.risks ?? []).map((risk) => ({ ...risk, source: 'plan' as const }))]
  for (const migration of migrations) if (migration.destructive) risks.push({ description: `Destructive migration ${migration.file}`, mitigation: 'Back up the affected tables; requires approval.', source: 'detected' })
  for (const path of files.modified.filter((file) => /\/migrations\//.test(file))) risks.push({ description: `Existing migration modified: ${path}. Applied migrations are immutable.`, source: 'detected' })
  const written = new Set([...files.created, ...files.modified])
  for (const { id, severity, file, line, message } of architecture) {
    if (severity === 'warning' && file && written.has(file)) risks.push({ description: `${id} in ${file}${line ? `:${line}` : ''}: ${message}`, source: 'detected' })
  }
  if (outOfScope.length > 0) risks.push({ description: `Changes outside the planned scope: ${outOfScope.slice(0, 5).join(', ')}${outOfScope.length > 5 ? '…' : ''}`, source: 'detected' })

  // A route is changed by its contract or by its file: both may change what it answers.
  const changedRoutes = [
    ...new Set([
      ...contracts.filter((change) => change.kind === 'route' && change.change !== 'removed').map((change) => change.id),
      ...project.modules.flatMap((module) => module.routes).filter((route) => files.created.includes(route.file) || files.modified.includes(route.file)).filter((route) => !isPage(route.contract)).map((route) => route.contract.id),
    ]),
  ].sort()
  const contractRun = testRun?.summary.contracts
  const whyNot = new Map((contractRun?.notVerified ?? []).map(({ route, reason }) => [route, reason]))
  const keepsContract = new Set((contractRun?.checked ?? []).map(({ route }) => route).filter((route) => !whyNot.has(route)))
  const uncheckedRoutes = testRun ? changedRoutes.filter((route) => !keepsContract.has(route)) : []

  const architectureErrors = architecture.filter((d) => d.severity === 'error').length
  const typeErrors = types?.filter((d) => d.severity === 'error').length ?? 0
  const notVerified: string[] = [
    ...acceptance.filter((criterion) => criterion.status === 'unverified').map((criterion) => {
      const verifiedBy = plan?.acceptance.find((entry) => entry.id === criterion.id)?.verifiedBy ?? []
      const files = verifiedBy.filter((expression) => isNonTestFile(root, expression))
      return `${criterion.id}: ${criterion.criterion || '(empty)'} — no passing test matched ${JSON.stringify(verifiedBy)}${files.length > 0 ? `. ${files.join(', ')} ${files.length > 1 ? 'are files' : 'is a file'} that \`fellow test\` does not run: ${NON_TEST_FILE_HINT}` : ''}`
    }),
    ...(testRun === null ? ['Tests were not run (--no-tests).'] : testRun.summary.category === 'environment' ? ['Tests could not run: environment not ready.'] : []),
    ...(types === null ? ['Type checking was not run.'] : []),
    ...system.notVerified.map(({ rules, reason }) => `${rules.join(', ')}, because ${reason}.`),
    ...uncheckedRoutes.map((route) => `Route ${route} changed and its contract was not verified${whyNot.has(route) ? `: ${whyNot.get(route)}` : ` (\`fellow make:contracts ${route.split('.')[0]}\` writes the test that does it)`}.`),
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
    system: { queries: system.queries, withoutTenant: system.withoutTenant, waiting: system.waiting, notVerified: system.notVerified },
    allowed: allowed.filter(({ file }) => written.has(file)),
    tests: testRun ? tests : null,
    risks,
    approvals,
    notVerified,
    diagnostics: [...planCheck.diagnostics, ...read.diagnostics, ...(testRun?.diagnostics ?? [])],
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
- ${mark(evidence.system.queries.refused === 0)} System: ${evidence.system.queries.checked} query(ies) accepted by PostgreSQL, ${evidence.system.queries.refused} refused, ${evidence.system.withoutTenant} entry(ies) without a tenant followed to the tables
- ${evidence.tests?.contracts ? `${mark(evidence.tests.contracts.failures.length === 0)} Contracts: ${evidence.tests.contracts.checked.length} route(s), ${evidence.tests.contracts.checked.reduce((sum, route) => sum + route.cases, 0)} drawn case(s), ${evidence.tests.contracts.failures.length} failure(s), ${evidence.tests.contracts.notVerified.length} not verified` : '⚠️ Contracts: no test ran `app.checkContracts()`'}
- ${evidence.tests ? `${mark(evidence.tests.category === 'pass')} Tests: ${evidence.tests.tests - evidence.tests.failures}/${evidence.tests.tests} passed (${evidence.tests.category})` : '⚠️ Tests: not run'}

## Risks
${list(evidence.risks.map((risk) => `${risk.description}${risk.mitigation ? ` — mitigation: ${risk.mitigation}` : ''} _(${risk.source})_`))}

## Warnings answered in the code
${list(evidence.allowed.map(({ id, file, line, reason, message }) => `${id} in \`${file}:${line}\`: ${message} Reason: ${reason}`))}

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
