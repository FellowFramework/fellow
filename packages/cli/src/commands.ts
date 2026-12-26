import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, parse, relative, resolve } from 'node:path'
import { compileOutput } from './compile'
import { BUN_MINIMUM, FELLOW_VERSION, FellowError, POSTGRESQL_MINIMUM, bunIsSupported, type KnowledgeSource, type RouteAccess, knowledgeText, closeDb, dbHealth, getEnv, hasErrors, getPool, installedModules, listErrorGroups, queueStats, signToken, type Diagnostic } from '@fellowframework/core'
import { FELLOW_MANIFEST } from '@fellowframework/core/manifest'
import { CLIENT_TYPES_FILE, bootProject, buildIntelligence, buildKnowledge, buildOpenApi, channelConfigured, checkSystem, databaseSchemaReport, declaredOperations, detectStackFromRoot, generateClientTypes, isProduction, loadProject, migrate, migrationStatus, operationsSince, operationsState, planModuleChanges, readPackageJson, sortModules, systemMap, tableAccess, tenantIsolationReport, validateProject, waitingWork, type Project, type SystemReport } from '@fellowframework/core/project'
import { accessDiagnostics, accessState } from './agent/access'
import { fileDigest, findApproval } from './agent/approvals'
import { addressHelp, connectionHelp, directProblem, ownerProblem } from './database-address'
import { DEV_SECRET_FILE, isDevelopmentSecret } from './dev-secret'
import { takeAllowed, type Allowed } from './agent/allow'
import { refusedComponents } from './agent/components'
import { lint } from './agent/lint'
import { writtenSecrets } from './agent/secrets'
import { codeDigest, rememberVerified } from './agent/gate'
import { directoryHasTests } from './agent/tasks'
import { affectedTests, contractsInWords, gitChangedFiles, runTests, type TestSummary } from './agent/tests'
import { validateAgentLayer } from './agent/layer'
import { RISK_RULES } from './agent/risks'
import { systemCode } from './agent/system'
import { TYPESCRIPT_RANGE, TypeApiUnavailable, NO_NAME, NO_NAME_ADVICE, hasContentMappers, hasTypeApi, installedTypeScript, installedVersion, openTypes, pathWithBunAsNode, typeScriptBin, uncheckedVueFiles } from './agent/types'
import { EXIT, UsageError, isAstroSite, listenFailure, paint, parsePort, renderDiagnostics, requireArg, type Command, type CommandContext, type CommandResult } from './runtime'

const accessLabel = (access: RouteAccess) => (typeof access === 'string' ? access : access.permission)


async function spawn(context: CommandContext, command: string[], capture = false, cwd = context.root, env: Record<string, string | undefined> = process.env) {
  const child = Bun.spawn(command, {
    cwd,
    stdout: capture || context.json ? 'pipe' : 'inherit',
    stderr: capture || context.json ? 'pipe' : 'inherit',
    stdin: 'ignore',
    env,
  })
  const [stdout, stderr] = await Promise.all([
    child.stdout ? new Response(child.stdout as ReadableStream).text() : '',
    child.stderr ? new Response(child.stderr as ReadableStream).text() : '',
  ])
  return { exitCode: await child.exited, stdout, stderr }
}

function localBin(context: CommandContext, name: string): string | null {
  let dir = context.root
  for (;;) {
    const candidate = join(dir, 'node_modules', '.bin', name)
    if (existsSync(candidate)) return candidate
    const parent = dirname(dir)
    if (parent === dir) return null
    dir = parent
  }
}

function environmentFailure(id: string, message: string, suggestion: string): CommandResult {
  return {
    exitCode: EXIT.ENVIRONMENT,
    diagnostics: [{ id, severity: 'error', rule: 'environment-ready', message, suggestion }],
  }
}

/** The code against the database it runs on (ADR 0050). */
export async function systemReport(context: CommandContext, project: Project): Promise<SystemReport> {
  const { code, reason, risks } = context.flags['no-types'] ? { code: null, risks: [], reason: 'the compiler was skipped (--no-types)' } : await systemCode(project)
  try {
    const report = await checkSystem(project, code, reason)
    // The rules that only read the code did not run either, for the same reason, also where there is no database to compare.
    const unread = report.notVerified.find((item) => item.reason === reason)
    const notVerified = code ? report.notVerified : [{ rules: [...(unread?.rules ?? []), ...RISK_RULES], reason }, ...report.notVerified.filter((item) => item !== unread)]
    return { ...report, notVerified, diagnostics: [...risks, ...report.diagnostics] }
  } finally {
    await closeDb()
  }
}

/** What the crossing covered, and what it did not: a clean result must not be taken for more than it is. */
function systemSummary({ queries, rows, withoutTenant, waiting, isolated, notVerified }: SystemReport): string[] {
  const covered = [
    ...(isolated ? [`${queries.checked + queries.refused} queries and ${rows.compared} row types`, ...(waiting > 0 ? [`${waiting} waiting job(s) and workflow(s)`] : [])] : []),
    ...(withoutTenant > 0 ? [`${withoutTenant} entries without a tenant`] : []),
  ]
  const left = [
    ...(queries.undecided > 0 ? [`${queries.undecided} queries whose values have no known type`] : []),
    ...(queries.dynamic > 0 ? [`${queries.dynamic} queries put together at run time`] : []),
    ...notVerified.map(({ rules, reason }) => `${rules.join(', ')}, because ${reason}`),
  ]
  return [...(covered.length ? [`Checked as a system: ${covered.join(', ')}.`] : []), ...left.map((item) => `Not verified: ${item}.`)]
}

type Check = { name: string; status: 'ok' | 'warn' | 'fail'; message: string; suggestion?: string; environment?: boolean }

/**
 * `operations` of app.ts against this installation: a copy that is late, and alerts that nobody would get. They are
 * failures in production only: a developer's database has no copies.
 */
async function operationsChecks(root: string): Promise<Check[]> {
  const failure = isProduction() ? 'fail' : 'warn'
  const { operations, problems, error } = await declaredOperations(root)
  if (error) return [{ name: 'operations', status: 'warn', message: `app.ts could not be loaded (${error}), so backup and alerts were not looked at.`, suggestion: 'Run `fellow check`.' }]
  if (problems.length > 0) return [{ name: 'operations', status: 'fail', message: problems.join('; '), suggestion: 'Fix `operations` in app.ts: the application does not start with it.' }]
  if (!operations) return []
  const checks: Check[] = []
  const state = await operationsState(operations)
  const at = (date: Date) => `${date.toISOString().slice(0, 16).replace('T', ' ')} UTC`
  if (state.backup) {
    const { last, kept, attempt, lateAt } = state.backup
    const message = `${last ? `The newest verified copy is from ${at(last.startedAt)} (${kept} kept).` : 'There is no verified copy.'}${attempt?.error ? ` The last attempt, at ${at(attempt.startedAt)}, failed: ${attempt.error}` : ''}`
    const suggestion = 'Run `fellow backup --due` where the copies are made: the cron of the server should call it.'
    checks.push(
      Date.now() > lateAt.getTime()
        ? { name: 'backup', status: failure, message, suggestion }
        : last && !attempt?.error
          ? { name: 'backup', status: 'ok', message }
          : { name: 'backup', status: 'warn', message, suggestion },
    )
  }
  if (operations.alerts) {
    // The channel is set by the boot, which may depend on variables that only this environment has.
    const problem = await bootProject(root).then(() => (channelConfigured('mail') ? null : 'the mail channel is not configured'), (cause: Error) => `the application did not boot here (${cause.message})`)
    // An episode is over after three hours without being seen: whoever looks less often than that tells it again each time.
    const { watchedSeconds } = state.worker
    // One that never looked is late from the day it could: the first deploy asks before the first worker is there.
    const unwatchedSeconds = watchedSeconds ?? (Date.now() - (await operationsSince()).getTime()) / 1000
    const watched = !isProduction() || (watchedSeconds !== null && watchedSeconds < 3 * 3600)
    const open = state.alerts.length > 0 ? `${state.alerts.length} open: ${state.alerts.map((alert) => `${alert.title} (last seen ${at(alert.seenAt)}${alert.notifiedAt ? '' : ', nobody was told yet'})`).join('; ')}.` : null
    checks.push(
      problem
        ? { name: 'alerts', status: failure, message: `Alerts for ${operations.alerts.to.join(', ')} would not be sent: ${problem}.`, suggestion: 'Call `configureNotifications({ mail: smtpChannel({ url, from }) })` in the boot of app.ts, with its variables set here.', environment: true }
        : !watched
          ? {
              name: 'alerts',
              status: unwatchedSeconds < 3 * 3600 ? 'warn' : 'fail',
              message: [watchedSeconds === null ? 'No worker has looked at the conditions yet: nobody would be told.' : `No worker looks at the conditions since ${at(new Date(Date.now() - watchedSeconds * 1000))}: nobody would be told.`, ...(open ? [open] : [])].join(' '),
              suggestion: 'Run `fellow work` with NODE_ENV=production and without --no-scheduler, or `fellow work --once` every hour.',
            }
          : open
            ? { name: 'alerts', status: 'warn', message: open }
            : { name: 'alerts', status: 'ok', message: isProduction() ? `None open; sent to ${operations.alerts.to.join(', ')}.` : 'Off: they are sent in production only (NODE_ENV).' },
    )
  }
  return checks
}

export type TypeChecker = 'tsc' | 'bun'

/**
 * Which type checker `fellow check` runs. `bun check`, which since Bun 1.5 follows TypeScript 7.1 and reads content
 * mappers, is the default (ADR 0044). `FELLOW_TYPECHECKER=tsc` runs the application's own `tsc` instead, when that is
 * the native compiler (7.1 or newer): never `tsc` 5.
 */
export function chooseTypeChecker(version: string | null, override = process.env.FELLOW_TYPECHECKER): TypeChecker {
  return override === 'tsc' && hasTypeApi(version) ? 'tsc' : 'bun'
}

/**
 * Type checks the project with `bun check`, or with `tsc --noEmit` of the application's TypeScript 7.1+ when
 * `FELLOW_TYPECHECKER=tsc`. Either one gets `--runExternalCode` when `tsconfig.json` declares `contentMappers`, with
 * Bun standing in for the `node` the mappers ask for. Never runs on Node.
 * A failed run that yields no parsable diagnostics is reported as an error: an unrunnable checker must never look green.
 */
export async function typecheck(context: CommandContext, files: string[] = []): Promise<Diagnostic[]> {
  const tsconfig = join(context.root, 'tsconfig.json')
  if (!existsSync(tsconfig)) return []
  const mappers = hasContentMappers(tsconfig)
  // The compiler of the package whose version was read, not whatever `.bin/tsc` points at.
  const tsc = typeScriptBin(context.root)
  const checker = tsc ? chooseTypeChecker(installedTypeScript(context.root)) : 'bun'
  const extra = mappers ? ['--runExternalCode'] : []
  const env = mappers ? { ...process.env, PATH: pathWithBunAsNode(context.root) } : process.env
  if (checker === 'tsc' && tsc) {
    const { exitCode, stdout, stderr } = await spawn(context, [process.execPath, '--bun', tsc, '--noEmit', ...extra, '--pretty', 'false'], true, context.root, env)
    return parseTypecheck(exitCode, stdout, stderr, mappers ? 'bun --bun tsc --noEmit --runExternalCode' : 'bun --bun tsc --noEmit')
  }
  // Run from filesystem root with an explicit `-p <abs-tsconfig>` so a `"check"` script in the
  // project's package.json (`"check": "fellow check --tests"`) never shadows Bun's built-in `bun check`.
  const runCwd = parse(context.root).root
  const absFiles = files.map((file) => resolve(context.root, file))
  const { exitCode, stdout, stderr } = await spawn(context, [process.execPath, 'check', ...extra, '--pretty=false', '-p', tsconfig, ...absFiles], true, runCwd, env)
  return parseTypecheck(exitCode, stdout, stderr, mappers ? 'bun check --runExternalCode -p tsconfig.json' : 'bun check -p tsconfig.json', { fromCwd: runCwd, projectRoot: context.root })
}

export function parseTypecheck(
  exitCode: number,
  stdout: string,
  stderr: string,
  commandHint = 'bun check -p tsconfig.json',
  paths?: { fromCwd: string; projectRoot: string },
): Diagnostic[] {
  const combined = `${stdout}\n${stderr}`
  const diagnostics: Diagnostic[] = [...combined.matchAll(/^(.+?)\((\d+),\d+\): error (TS\d+): (.+)$/gm)].map((match) => ({
    id: match[3]!,
    severity: 'error' as const,
    rule: 'type-check',
    file: paths ? relative(paths.projectRoot, resolve(paths.fromCwd, match[1]!)).split('\\').join('/') : match[1]!,
    line: Number(match[2]),
    message: match[4]!,
    ...(NO_NAME.has(match[3]!) && { suggestion: NO_NAME_ADVICE }),
  }))
  if (exitCode === 0 || diagnostics.length > 0) return diagnostics
  const output = combined.trim().split('\n').slice(0, 5).join('\n')
  return [{
    id: 'FW-ENV-006',
    severity: 'error',
    rule: 'type-check-ran',
    message: `The type checker exited with code ${exitCode} without reporting diagnostics, so the types were not verified.${output ? `\n${output}` : ''}`,
    suggestion: `Run \`${commandHint}\` to see the failure, or pass --no-types to skip type checking explicitly.`,
  }]
}

/** Writes src/fellow.gen.ts when the project has a frontend. Returns whether the file changed. */
export function writeClientTypes(context: CommandContext, project: Awaited<ReturnType<typeof loadProject>>): { path: string; changed: boolean } | null {
  if (!existsSync(join(context.root, 'src'))) return null
  const target = join(context.root, CLIENT_TYPES_FILE)
  const content = generateClientTypes(project)
  const changed = !existsSync(target) || readFileSync(target, 'utf8') !== content
  if (changed) writeFileSync(target, content)
  return { path: CLIENT_TYPES_FILE, changed }
}

/** Errors the routes answered with during the tests of contracts, and no contract declares: who calls cannot expect them. */
function undeclaredErrors(project: Project, tests: TestSummary): Diagnostic[] {
  const files = new Map(project.modules.flatMap((module) => module.routes.map((route) => [route.contract.id, route.file] as const)))
  return (tests.contracts?.undeclared ?? []).map(({ route, status, code }) => ({
    id: 'FW-ROUTE-014',
    severity: 'warning',
    rule: 'errors-are-declared',
    file: files.get(route),
    message: `${route} answered ${status} \`${code}\`, and its contract does not say that it may.`,
    suggestion: `Add '${code}' to \`errors\` of the route: the OpenAPI document and the client get it from there.`,
  }))
}

export interface ProjectReading {
  /** Of every reader. The ones of the type checker are also apart. */
  diagnostics: Diagnostic[]
  types: Diagnostic[]
  allowed: Allowed[]
  /** Files the linter read, or `null` when the project does not ask for it. */
  linted: number | null
  system: Awaited<ReturnType<typeof systemReport>>
}

/**
 * All that is known by reading a project and running none of it: its rules, the types, the linter, secrets, and the code
 * compared with the database.
 */
export async function readProject(context: CommandContext, project: Project): Promise<ProjectReading> {
  const { root } = context
  const deep = !context.flags['no-types']
  const rules = [...validateProject(project), ...validateAgentLayer(root).diagnostics]
  if (existsSync(join(root, 'package.json'))) {
    try {
      readPackageJson(root)
    } catch (cause) {
      rules.push({ id: 'FW-LOAD-001', severity: 'error', rule: 'file-must-load', file: 'package.json', message: (cause as Error).message, suggestion: 'Fix it: the dependencies and the scripts are read from there.' })
    }
  }
  // An Astro site without modules has no route contracts, so no generated client either.
  const isAstro = isAstroSite(root)
  if (!(isAstro && project.modules.length === 0) && existsSync(join(root, 'src')) && !hasErrors(project.diagnostics)) {
    const generated = join(root, CLIENT_TYPES_FILE)
    if (!existsSync(generated) || readFileSync(generated, 'utf8') !== generateClientTypes(project)) {
      rules.push({ id: 'FW-GEN-003', severity: 'error', rule: 'generated-client-up-to-date', file: CLIENT_TYPES_FILE, message: 'The generated client types are out of date with the route contracts.', suggestion: 'Run `fellow types`.' })
    }
  }
  // Astro writes the types of content collections and of `astro:*` modules on `astro sync`: a new site has none
  // yet, and every page would fail for a reason that is not in the code.
  const astro = deep && isAstro && !existsSync(join(root, '.astro', 'types.d.ts')) ? localBin(context, 'astro') : null
  if (astro) await spawn(context, [process.execPath, '--bun', astro, 'sync'], true)
  const [types, system, linter, refused] = await Promise.all([deep ? typecheck(context) : [], systemReport(context, project), lint(root, deep), deep && !isAstro ? refusedComponents(root, project) : []])
  // A module that did not load has no roles or routes to compare: its own error comes first.
  if (!hasErrors(project.diagnostics)) rules.push(...accessDiagnostics(accessState(project)))
  // The catalog shows the tables that a migration protects without writing their names.
  const isolated = new Set(system.isolated)
  const said = rules.filter((item) => item.id !== 'FW-MIG-003' || !isolated.has(String(item.data?.table)))
  return { ...takeAllowed(root, [...said, ...types, ...refused, ...system.diagnostics, ...linter.diagnostics, ...writtenSecrets(root)]), types, linted: linter.files, system }
}

export const projectCommands: Command[] = [
  {
    name: 'types',
    summary: 'Generate src/fellow.gen.ts: route table and types for the browser client (Vue or React), from the contracts.',
    usage: 'fellow types',
    mutates: true,
    async run(context) {
      const project = await loadProject(context.root)
      if (hasErrors(project.diagnostics)) return { exitCode: EXIT.FAILED, diagnostics: project.diagnostics, text: renderDiagnostics(project.diagnostics) }
      const result = writeClientTypes(context, project)
      return { data: result, text: result ? `${result.changed ? 'Updated' : 'Unchanged'} ${result.path}` : 'No src/ directory: nothing to generate.' }
    },
  },
  {
    name: 'check',
    summary: 'Run the Architecture Validator, the type checker, the linter (`[lint]` in bunfig.toml), the search for written secrets and the comparison of the code with the database (and tests with --tests).',
    usage: 'fellow check [--tests [--affected [--since <ref>]] [--parallel] [--aot]] [--strict] [--no-types]',
    options: [
      { name: 'tests', type: 'boolean', description: 'Also run the test suite.' },
      { name: 'affected', type: 'boolean', description: 'With --tests, run only tests affected by git changes.' },
      { name: 'since', type: 'string', description: 'Git reference for --affected. Default: HEAD.' },
      { name: 'parallel', type: 'boolean', description: 'With --tests, run test files in parallel using `bun test --parallel`: job queues and database connections are split, the database is shared.' },
      { name: 'aot', type: 'boolean', description: 'With --tests, compile the tests and the code they import to machine code, as `fellow build` does, and run that: what differs from the interpreter shows here, and not in production (experimental in Bun).' },
      { name: 'strict', type: 'boolean', description: 'Treat warnings as failures. New projects do, in `bun run check` and in their CI.' },
      { name: 'no-types', type: 'boolean', description: 'Skip the type checker, and the rules that read the code through the compiler.' },
    ],
    async run(context) {
      // What is written while the check runs was not seen by it.
      const code = (context.flags.tests ? !context.flags.affected : !directoryHasTests(context.root)) && !context.flags['no-types'] ? codeDigest(context.root) : null
      const project = await loadProject(context.root)
      const { allowed, linted, system, ...read } = await readProject(context, project)
      const diagnostics = read.diagnostics
      let tests: TestSummary | undefined
      let environment = false
      if (context.flags.tests) {
        let testFiles: string[] | undefined
        if (context.flags.affected) {
          const changed = gitChangedFiles(context.root, String(context.flags.since ?? 'HEAD'))
          if (changed) {
            const affected = affectedTests(project, changed)
            // Something of no module changed: also the tests of no module run, when there is one.
            if (!affected.all || !directoryHasTests(context.root)) testFiles = affected.files.map((file) => (file.startsWith('.') || file.startsWith('/') ? file : `./${file}`))
          }
        }
        if (testFiles && testFiles.length === 0) {
          tests = { category: 'pass', tests: 0, failures: 0, skipped: 0, files: [], failed: [] }
        } else {
          const result = await runTests(context.root, { files: testFiles, parallel: !!context.flags.parallel, aot: !!context.flags.aot, output: context.json })
          tests = result.summary
          environment = tests.category === 'environment' || tests.category === 'infrastructure'
          const said = takeAllowed(context.root, undeclaredErrors(project, tests))
          diagnostics.push(...result.diagnostics, ...said.diagnostics)
          allowed.push(...said.allowed)
        }
      }
      const failed = hasErrors(diagnostics) || (!!context.flags.strict && diagnostics.some((d) => d.severity === 'warning'))
      const environmentIds = new Set(['FW-ENV-002', 'FW-ENV-005', 'FW-ENV-006'])
      if (diagnostics.some((d) => d.id === 'FW-ENV-006')) environment = true
      if (code && !failed) rememberVerified(context.root, { check: { code, strict: !!context.flags.strict } })
      const vueFiles = context.flags['no-types'] ? 0 : await uncheckedVueFiles(context.root)
      return {
        exitCode: failed ? (environment && !diagnostics.some((d) => d.severity === 'error' && !environmentIds.has(d.id)) ? EXIT.ENVIRONMENT : EXIT.FAILED) : EXIT.OK,
        data: {
          modules: project.modules.length,
          routes: project.modules.reduce((sum, module) => sum + module.routes.length, 0),
          tests,
          ...(vueFiles > 0 && { notTypeChecked: { vue: vueFiles } }),
          ...(linted !== null && { linted }),
          ...(allowed.length > 0 && { allowed }),
          system: { queries: system.queries, rows: system.rows, withoutTenant: system.withoutTenant, waiting: system.waiting, notVerified: system.notVerified, ms: system.ms },
        },
        diagnostics,
        text: [
          renderDiagnostics(diagnostics) || paint.green('No problems found.'),
          ...(vueFiles > 0 ? [paint.dim(`Not type checked: the script and template of ${vueFiles} .vue file(s). \`fellow docs vue\` says how to turn it on.`)] : []),
          ...systemSummary(system).map((line) => paint.dim(line)),
          ...(linted ? [paint.dim(`Linted: ${linted} files.`)] : []),
          ...(allowed.length > 0 ? [paint.dim(`Allowed in the code (${allowed.length}):\n${allowed.map(({ id, file, line, reason }) => `  ${id} ${file}:${line} ${reason}`).join('\n')}`)] : []),
          ...(tests ? [`\nTests: ${tests.tests - tests.failures}/${tests.tests} passed (${tests.category})`] : []),
          ...(tests?.contracts ? [paint.dim(contractsInWords(tests.contracts))] : []),
          ...(failed && !hasErrors(diagnostics) ? [paint.yellow('\nRefused: with --strict a warning fails the check. Fix it or, when the code is right as it is, answer it there with the reason (`fellow docs diagnostics`).')] : []),
        ].join('\n'),
      }
    },
  },
  {
    name: 'doctor',
    summary: 'Diagnose the environment: runtime, configuration, database, migrations and modules.',
    usage: 'fellow doctor',
    async run(context) {
      const checks: Check[] = []
      checks.push(
        bunIsSupported(Bun.version)
          ? { name: 'runtime', status: 'ok', message: `Bun ${Bun.version}` }
          : { name: 'runtime', status: 'fail', message: `Bun ${Bun.version} is too old: Fellow needs Bun ${BUN_MINIMUM} or newer (ADR 0043).`, suggestion: 'Run `bun upgrade`.', environment: true },
      )
      const project = await loadProject(context.root)
      const stack = detectStackFromRoot(context.root, project)
      const isAstro = stack.blueprint.template === 'astro'
      checks.push(
        stack.drift.length > 0
          ? { name: 'stack', status: 'warn', message: `${stack.blueprint.template} (${stack.source}), drift: ${stack.drift.join(' ')}`, suggestion: 'Run `fellow stack` to reconcile `.fellow/stack.json`.' }
          : { name: 'stack', status: 'ok', message: `${stack.blueprint.template} (${stack.source}) · frontend:${stack.blueprint.answers.frontend} · db:${stack.blueprint.answers.database} · deploy:${stack.blueprint.deploy.target}` },
      )
      const diagnostics = validateProject(project)
      const errorCount = diagnostics.filter((d) => d.severity === 'error').length
      checks.push(
        project.modules.length === 0
          ? isAstro
            ? { name: 'modules', status: 'ok', message: 'Astro site (no Fellow server modules).' }
            : { name: 'modules', status: 'warn', message: 'No modules found.', suggestion: 'Run `fellow make:module <id>`.' }
          : errorCount > 0
            ? { name: 'modules', status: 'fail', message: `${project.modules.length} module(s), ${errorCount} architecture error(s).`, suggestion: 'Run `fellow check`.' }
            : { name: 'modules', status: 'ok', message: `${project.modules.length} module(s), architecture valid.` },
      )
      const requiredRuntimePkgs = isAstro ? ['astro', '@fellowframework/astro'] : ['nitro/builder', '@fellowframework/build']
      for (const pkg of requiredRuntimePkgs) {
        let found = false
        try {
          Bun.resolveSync(pkg, context.root)
          found = true
        } catch {}
        checks.push(found ? { name: pkg, status: 'ok', message: 'installed' } : { name: pkg, status: 'fail', message: 'not installed', suggestion: 'Run `bun install`.', environment: true })
      }
      const nitro = isAstro ? null : installedVersion('nitro', context.root)
      const testedNitro = FELLOW_MANIFEST.requirements.nitro
      if (nitro && nitro !== testedNitro) {
        checks.push({ name: 'nitro version', status: 'warn', message: `Nitro ${nitro} is installed; this Fellow is tested with ${testedNitro}.`, suggestion: `Set "nitro" to "${testedNitro}" in package.json (\`fellow upgrade\` raises an older one) and run \`bun install\`.` })
      }
      const typescript = installedTypeScript(context.root)
      checks.push(
        hasTypeApi(typescript)
          ? { name: 'typescript', status: 'ok', message: `TypeScript ${typescript} (native compiler: \`fellow check\` runs it, and \`fellow inspect\` answers from its API).` }
          : { name: 'typescript', status: 'warn', message: typescript ? `TypeScript ${typescript}: types are checked by \`bun check\`, and \`fellow inspect\` is unavailable.` : 'TypeScript is not installed.', suggestion: `Run \`bun add -d typescript@${TYPESCRIPT_RANGE}\`.` },
      )
      // Fellow builds and serves without Vite (ADR 0017); a leftover Vite setup means a second, unsupported toolchain.
      const viteLeftovers = isAstro ? [] : ['vite.config.ts', 'vite.config.js', 'vite.config.mjs'].filter((file) => existsSync(join(context.root, file)))
      if (viteLeftovers.length) checks.push({ name: 'toolchain', status: 'warn', message: `${viteLeftovers.join(', ')} found; Fellow does not use Vite.`, suggestion: 'Remove the Vite config and the vite / @vitejs/* dependencies.' })
      let env: ReturnType<typeof getEnv> | undefined
      try {
        env = getEnv()
        checks.push({ name: 'configuration', status: 'ok', message: 'Framework environment variables are valid.' })
      } catch (cause) {
        const details = (cause as FellowError).details as { variable: string; message: string }[] | undefined
        checks.push({ name: 'configuration', status: 'fail', message: details?.map((d) => `${d.variable}: ${d.message}`).join('; ') ?? String(cause), suggestion: 'Fix the variables in .env (see .env.example).', environment: true })
      }
      // Each module's `config.ts` (defineConfig) is validated here, before a request reaches it and fails with config.invalid.
      for (const module of project.modules) {
        if (!module.config) continue
        let issues: { variable: string; message: string }[]
        try {
          issues = module.config.definition.check()
        } catch (cause) {
          issues = [{ variable: module.config.file, message: (cause as Error).message }]
        }
        checks.push(
          issues.length === 0
            ? { name: `config ${module.id}`, status: 'ok', message: `${module.config.file} is valid.` }
            : { name: `config ${module.id}`, status: 'fail', message: issues.map((issue) => `${issue.variable}: ${issue.message}`).join('; '), suggestion: `Set them in .env; ${module.config.file} describes each variable.`, environment: true },
        )
      }
      const needsDatabase = stack.blueprint.answers.database === 'postgres' || project.modules.some((m) => m.migrations.length > 0)
      const needsSecret =
        stack.blueprint.answers.auth !== 'none' ||
        stack.blueprint.answers.tenancy === 'multi' ||
        project.modules.some((m) => m.routes.some((r) => r.contract.access !== 'public'))
      if (env) {
        checks.push(
          env.FELLOW_SECRET
            ? { name: 'secret', status: 'ok', message: isDevelopmentSecret(context.root) ? `The one that \`fellow dev\` made for this computer (${DEV_SECRET_FILE}). A server needs its own.` : 'FELLOW_SECRET is set.' }
            : !needsSecret
              ? { name: 'secret', status: 'ok', message: 'Not required (all routes are public).' }
              : isProduction()
                ? { name: 'secret', status: 'fail', message: 'FELLOW_SECRET is not set: access tokens and signed file addresses will fail.', suggestion: 'Set FELLOW_SECRET in the environment of the server: `openssl rand -hex 32`.', environment: true }
                : { name: 'secret', status: 'warn', message: 'FELLOW_SECRET is not set: `fellow dev` makes one for this computer, and a server needs its own.', suggestion: 'Nothing to do here. On a server: `openssl rand -hex 32`, in its environment.' },
        )
        if (!env.DATABASE_URL && !needsDatabase) {
          checks.push({ name: 'database', status: 'ok', message: 'Not configured (database="none").' })
        } else if (!env.DATABASE_URL) {
          checks.push({ name: 'database', status: 'fail', message: 'DATABASE_URL is not set.', suggestion: addressHelp(context.root), environment: true })
        } else {
          const health = await dbHealth()
          if (!health.ok) {
            checks.push({ name: 'database', status: 'fail', message: `Cannot connect: ${health.error}`, suggestion: connectionHelp(context.root, health.error ?? ''), environment: true })
          } else {
            checks.push(
              health.tooOld
                ? { name: 'database', status: 'fail', message: `PostgreSQL ${health.serverVersion} is too old: Fellow needs PostgreSQL ${POSTGRESQL_MINIMUM} or newer (ADR 0063).`, suggestion: 'Move the database to a newer server: `fellow docs upgrading` says how.', environment: true }
                : { name: 'database', status: 'ok', message: `PostgreSQL ${health.serverVersion} as "${health.role}" (${health.latencyMs} ms)` },
            )
            checks.push(
              health.bypassesRls
                ? { name: 'tenant isolation', status: 'fail', message: `Role "${health.role}" bypasses row-level security, so tenant isolation is NOT enforced by the database.`, suggestion: 'Connect with a role that is neither SUPERUSER nor BYPASSRLS.', environment: true }
                : { name: 'tenant isolation', status: 'ok', message: `Role "${health.role}" is subject to row-level security.` },
            )
            if (process.env.DATABASE_DIRECT_URL) {
              const problem = await directProblem()
              checks.push(
                problem
                  ? { name: 'direct connection', status: 'fail', message: problem, suggestion: 'Set DATABASE_DIRECT_URL to the database of DATABASE_URL without the pooler, or remove it: messages between processes arrive through it, and `fellow restore` writes through it.', environment: true }
                  : { name: 'direct connection', status: 'ok', message: 'DATABASE_DIRECT_URL leads to the same database.' },
              )
            }
            const problem = await ownerProblem()
            if (problem) checks.push({ name: 'role of the migrations', status: 'fail', message: problem, suggestion: 'Set FELLOW_MIGRATE_DATABASE_URL to the role that owns the tables of DATABASE_URL.', environment: true })
            try {
              const { tables, owned, closed, kept, creates } = await tableAccess()
              const names = (tables: string[]) => `${tables.slice(0, 5).join(', ')}${tables.length > 5 ? ` and ${tables.length - 5} more` : ''}`
              if (owned.length > 0) {
                checks.push({ name: 'owner of the tables', status: 'warn', message: `Role "${health.role}" owns ${owned.length} table(s): code that runs in the application can switch off a policy or a trigger.`, suggestion: 'Let another role own them, with FELLOW_MIGRATE_DATABASE_URL for `fellow migrate` (`fellow docs deployment`, "Two roles").' })
              } else if (closed.length > 0) {
                checks.push({ name: 'owner of the tables', status: 'warn', message: `Role "${health.role}" cannot read ${names(closed)}.`, suggestion: 'Run `fellow migrate` with FELLOW_MIGRATE_DATABASE_URL: it opens to the application what nobody closed.' })
              } else if (tables > 0 && creates.length === 0) {
                checks.push({ name: 'owner of the tables', status: 'ok', message: `They belong to another role: "${health.role}" reads and writes rows, and cannot change what protects them.${kept.length > 0 ? ` Closed to it: ${names(kept)}.` : ''}` })
              }
              if (owned.length === 0 && tables > 0 && creates.length > 0) {
                checks.push({ name: 'owner of the tables', status: 'warn', message: `Role "${health.role}" can create in the ${creates.join(' and in the ')}, and what it creates is its own.`, suggestion: `As a superuser: ${creates.map((place) => `revoke create on ${place} from "${health.role}", public;`).join(' ')}` })
              }
            } catch (cause) {
              checks.push({ name: 'owner of the tables', status: 'fail', message: (cause as Error).message, environment: true })
            }
            try {
              // Read only: a table that the application creates here would belong to it.
              const states = await migrationStatus(project, { readOnly: true })
              const pending = states.filter((state) => state.status === 'pending').length
              const changed = states.filter((state) => state.status === 'changed')
              const empty = states.filter((state) => state.status === 'empty').length
              checks.push(
                changed.length > 0
                  ? { name: 'migrations', status: 'fail', message: `Applied migrations were modified: ${changed.map((state) => state.file).join(', ')}`, suggestion: 'Restore the original files and add a new migration instead.' }
                  : pending > 0
                    ? { name: 'migrations', status: 'warn', message: `${pending} pending migration(s).`, suggestion: 'Run `fellow migrate`.' }
                    : { name: 'migrations', status: 'ok', message: `${states.length - empty} migration(s) applied${empty > 0 ? `, and ${empty} with only comments` : ''}.` },
              )
            } catch (cause) {
              checks.push({ name: 'migrations', status: 'fail', message: (cause as Error).message, environment: true })
            }
            try {
              const changes = await planModuleChanges(project).catch((cause: FellowError) => cause)
              // A new database has no table of modules yet: they are all still to install, and the first migration makes it.
              const [table] = (await getPool()`select to_regclass('fellow_modules') is not null as ready`) as { ready: boolean }[]
              const installedIds = new Set((table?.ready ? await installedModules() : []).filter((row) => row.status !== 'uninstalled').map((row) => row.id))
              const missingCode = [...installedIds].filter((id) => !project.modules.some((module) => module.id === id))
              if (changes instanceof Error) {
                checks.push({ name: 'modules', status: 'fail', message: changes.message, suggestion: 'Deploy a release with a newer version, or run `fellow module:upgrade`.' })
              } else {
                const pending = changes.filter((change) => change.action !== 'unchanged')
                checks.push(
                  missingCode.length > 0
                    ? { name: 'modules', status: 'warn', message: `Installed modules without code in this release: ${missingCode.join(', ')}.`, suggestion: 'Restore their code or uninstall them (`fellow module:uninstall`).' }
                    : pending.length > 0
                      ? { name: 'modules', status: 'warn', message: `Module changes pending: ${pending.map((c) => `${c.module} ${c.from ?? 'new'} → ${c.to}`).join(', ')}.`, suggestion: 'Run `fellow migrate`.' }
                      : { name: 'modules', status: 'ok', message: `${changes.length} module(s) installed at the release version.` },
                )
              }
              const needs = new Set(project.modules.flatMap((module) => module.manifest?.requires ?? []))
              const unmet = [
                ...(needs.has('redis') && !process.env.REDIS_URL ? ['redis (REDIS_URL)'] : []),
                ...((needs.has('storage') && !process.env.FELLOW_STORAGE) ? ['storage (FELLOW_STORAGE)'] : []),
              ]
              if (unmet.length > 0) checks.push({ name: 'module requirements', status: 'warn', message: `Modules require services that are not configured: ${unmet.join(', ')}.`, suggestion: 'Configure them in .env (see `fellow docs modules`).' })
            } catch (cause) {
              checks.push({ name: 'modules', status: 'fail', message: (cause as Error).message, environment: true })
            }
            try {
              const report = await tenantIsolationReport(project)
              checks.push(
                report.ok
                  ? { name: 'row-level security', status: 'ok', message: `${report.tables.filter((t) => !t.global).length} tenant table(s) isolated by RLS (enabled, forced, tenant policy).` }
                  : { name: 'row-level security', status: 'fail', message: `Tables with tenant_id that the database does not isolate: ${report.unprotected.join(', ')}.`, suggestion: 'Enable and force row level security with a tenant policy in a new migration, or mark the table "-- fellow:global <table>".' },
              )
            } catch (cause) {
              checks.push({ name: 'row-level security', status: 'fail', message: (cause as Error).message, environment: true })
            }
            try {
              const stats = await queueStats()
              const ready = stats.queues.reduce((sum, queue) => sum + queue.ready, 0)
              const dead = stats.queues.reduce((sum, queue) => sum + queue.dead, 0)
              const oldest = Math.max(0, ...stats.queues.map((queue) => queue.oldestReadySeconds ?? 0))
              checks.push(
                ready > 0 && stats.workers.length === 0
                  ? { name: 'workers', status: 'warn', message: `${ready} job(s) ready and no live worker (oldest waiting ${oldest}s).`, suggestion: 'Start a worker: `fellow work`.' }
                  : { name: 'workers', status: 'ok', message: `${stats.workers.length} live worker(s), ${ready} job(s) ready.` },
              )
              if (dead > 0) checks.push({ name: 'dead jobs', status: 'warn', message: `${dead} job(s) failed permanently.`, suggestion: 'Inspect with `fellow queue:list --status dead` and `fellow diagnose <id>`; retry with `fellow queue:retry`.' })
              const [overdue] = (await getPool()`select count(*)::int as n from fellow_workflows where status in ('sleeping', 'waiting') and wake_at < now() - interval '5 minutes'`) as { n: number }[]
              if (overdue && overdue.n > 0) checks.push({ name: 'workflows', status: 'warn', message: `${overdue.n} workflow(s) past their wake-up time.`, suggestion: 'Make sure a worker runs (`fellow work`): it resumes overdue workflows.' })
              const errors = await listErrorGroups({ sinceHours: 24, limit: 500 })
              if (errors.length > 0) checks.push({ name: 'errors', status: 'warn', message: `${errors.length} error group(s) in the last 24 hours (${errors.reduce((sum, group) => sum + group.count, 0)} occurrence(s)).`, suggestion: 'Run `fellow errors` and `fellow diagnose <fingerprint>`.' })
              checks.push(...(await operationsChecks(context.root)))
            } catch {
              // Operations tables arrive with migrations 0008 and 0012; the migrations check already reports pending ones.
            }
          }
          await closeDb()
        }
        if (stack.blueprint.answers.cache === 'redis') {
          checks.push(
            process.env.FELLOW_CACHE === 'redis' && process.env.REDIS_URL
              ? { name: 'cache', status: 'ok', message: 'Cache server configured (FELLOW_CACHE=redis).' }
              : { name: 'cache', status: 'warn', message: 'Stack expects a cache server (Redis, Valkey or KiviDB), but FELLOW_CACHE=redis / REDIS_URL is not set.', suggestion: 'Set FELLOW_CACHE=redis and REDIS_URL in .env.' },
          )
        }
        if (stack.blueprint.answers.cache === 'postgres') {
          checks.push(
            process.env.FELLOW_CACHE === 'postgres'
              ? { name: 'cache', status: 'ok', message: 'Shared cache in PostgreSQL configured (FELLOW_CACHE=postgres).' }
              : { name: 'cache', status: 'warn', message: 'Stack expects the shared cache in PostgreSQL, but FELLOW_CACHE=postgres is not set.', suggestion: 'Set FELLOW_CACHE=postgres in .env.' },
          )
        }
        if (stack.blueprint.answers.storage === 's3') {
          checks.push(
            process.env.FELLOW_STORAGE === 's3' && process.env.S3_BUCKET
              ? { name: 'storage', status: 'ok', message: `S3 storage configured (bucket "${process.env.S3_BUCKET}").` }
              : { name: 'storage', status: 'warn', message: 'Stack expects S3 storage, but FELLOW_STORAGE=s3 / S3_BUCKET is not set.', suggestion: 'Set FELLOW_STORAGE=s3, S3_BUCKET and credentials in .env.' },
          )
        }
      }
      const failed = checks.filter((check) => check.status === 'fail')
      const icon = { ok: paint.green('ok  '), warn: paint.yellow('warn'), fail: paint.red('fail') }
      return {
        exitCode: failed.length === 0 ? EXIT.OK : failed.some((check) => check.environment) ? EXIT.ENVIRONMENT : EXIT.FAILED,
        data: { fellow: FELLOW_VERSION, checks: checks.map(({ environment, ...check }) => check) },
        text: checks.map((check) => `${icon[check.status]} ${paint.bold(check.name)}: ${check.message}${check.suggestion ? `\n     ${paint.dim(`fix: ${check.suggestion}`)}` : ''}`).join('\n'),
      }
    },
  },
  {
    name: 'migrate',
    summary: 'Apply pending migrations in dependency order, and say which waiting jobs and workflows this release does not understand.',
    usage: 'fellow migrate [--dry-run] [--allow-destructive]',
    options: [
      { name: 'dry-run', type: 'boolean', description: 'Show what would run.' },
      { name: 'allow-destructive', type: 'boolean', description: 'Run destructive migrations that a person approved with `fellow approve migration.destructive <file>`.' },
    ],
    mutates: true,
    async run(context) {
      const project = await loadProject(context.root)
      if (hasErrors(project.diagnostics)) return { exitCode: EXIT.FAILED, diagnostics: project.diagnostics, text: renderDiagnostics(project.diagnostics) }
      // The same release step serves every application: one that keeps nothing in a database has nothing to do here.
      if (!process.env.DATABASE_URL && !process.env.FELLOW_MIGRATE_DATABASE_URL && detectStackFromRoot(context.root, project).blueprint.answers.database === 'none') {
        return { data: { applied: [], planned: [], modules: [], vacuumed: [], empty: [], waiting: null }, text: 'Nothing to migrate: this application has no database.' }
      }
      try {
        if (context.flags['allow-destructive'] && !context.flags['dry-run']) {
          const planned = await migrate(project, { dryRun: true })
          const unapproved = planned.planned.filter((state) => state.destructive && !findApproval(context.root, 'migration.destructive', state.file, fileDigest(context.root, state.file) ?? ''))
          if (unapproved.length > 0) {
            return {
              exitCode: EXIT.FAILED,
              data: { unapproved: unapproved.map((state) => state.file) },
              diagnostics: unapproved.map((state) => ({ id: 'FW-APPROVAL-001', severity: 'error' as const, rule: 'destructive-migration-approved', file: state.file, message: 'Destructive migration has no human approval for its current content.', suggestion: `A person reviews the file and runs \`fellow approve migration.destructive ${state.file}\`.` })),
            }
          }
        }
        const result = await migrate(project, { dryRun: !!context.flags['dry-run'], allowDestructive: !!context.flags['allow-destructive'] })
        const list = context.flags['dry-run'] ? result.planned : result.applied
        // What the running release left in the queue is about to be this one's. The migration already ran, so a failure
        // here is said and does not undo it.
        const waiting = await waitingWork(project).catch((cause: Error) => ({ waiting: null, diagnostics: [] as Diagnostic[], notVerified: cause.message }))
        return {
          data: { ...result, waiting: waiting.waiting },
          diagnostics: waiting.diagnostics,
          text: [
            list.length === 0 ? 'Nothing to migrate.' : `${context.flags['dry-run'] ? 'Would apply' : 'Applied'}:\n${list.map((state) => `  ${state.file}${state.destructive ? paint.red(' (destructive)') : ''}`).join('\n')}`,
            ...result.empty.map((file) => paint.yellow(`Not applied, it has no statement yet: ${file}`)),
            ...result.modules.filter((change) => change.action !== 'unchanged').map((change) => `  module ${change.module}: ${change.from ?? 'new'} → ${change.to} (${change.action})`),
            ...('notVerified' in waiting ? [paint.dim(`Not verified: the waiting jobs and workflows, because ${waiting.notVerified}.`)] : waiting.diagnostics.length > 0 ? [`\n${renderDiagnostics(waiting.diagnostics)}`] : []),
          ].join('\n'),
        }
      } finally {
        await closeDb()
      }
    },
  },
  {
    name: 'migrate:status',
    summary: 'Show the state of every migration.',
    usage: 'fellow migrate:status',
    async run(context) {
      const project = await loadProject(context.root)
      try {
        const states = await migrationStatus(project, { readOnly: true })
        return { data: { migrations: states }, text: states.map((state) => `${state.status.padEnd(8)} ${state.file}`).join('\n') || 'No migrations.' }
      } finally {
        await closeDb()
      }
    },
  },
  {
    name: 'inspect',
    summary: 'Resolved types of what a file exports, from the TypeScript compiler: signatures, the shapes a route accepts and returns, and who uses each symbol.',
    usage: 'fellow inspect <file> [--symbol <name>] [--refs] [--full]',
    options: [
      { name: 'symbol', type: 'string', description: 'Only this export.' },
      { name: 'refs', type: 'boolean', description: 'List where each symbol is used (file and line).' },
      { name: 'full', type: 'boolean', description: 'Do not shorten long types.' },
    ],
    async run(context) {
      const file = requireArg(context, 0, 'file')
      if (!existsSync(resolve(context.root, file))) throw new UsageError(`File not found: ${file}. Pass a path relative to the project root.`)
      let types: Awaited<ReturnType<typeof openTypes>> | undefined
      try {
        types = await openTypes(context.root)
        const result = await types.inspect(file, { symbol: typeof context.flags.symbol === 'string' ? context.flags.symbol : undefined, references: !!context.flags.refs, full: !!context.flags.full })
        const lines = result.symbols.flatMap((symbol) => [
          `${paint.bold(symbol.name)}  ${symbol.kind}${symbol.line ? `  ${result.file}:${symbol.line}` : ''}`,
          ...(symbol.doc ? [`  ${symbol.doc.split('\n')[0]}`] : []),
          ...(symbol.shapes ? Object.entries(symbol.shapes).map(([name, shape]) => `  ${name}: ${shape}`) : [`  ${symbol.type}`]),
          ...(symbol.references ? [symbol.references.length ? `  used in: ${symbol.references.map((reference) => `${reference.file}:${reference.line}`).join(', ')}` : '  not used elsewhere'] : []),
        ])
        return { data: result, text: lines.length ? lines.join('\n') : `${result.file} exports nothing${context.flags.symbol ? ` named ${String(context.flags.symbol)}` : ''}.` }
      } catch (cause) {
        if (cause instanceof TypeApiUnavailable) return { exitCode: EXIT.ENVIRONMENT, diagnostics: [cause.diagnostic], text: renderDiagnostics([cause.diagnostic]) }
        throw cause
      } finally {
        await types?.close()
      }
    },
  },
  {
    name: 'intel',
    summary: 'Project Intelligence: a machine-readable map of modules, routes, schemas, permissions, tables and tests, and of what each route, page, schedule, job and workflow reads, writes and starts.',
    usage: 'fellow intel [--module <id>] [--write]',
    options: [
      { name: 'module', type: 'string', description: 'Only this module (the map of a large application can be long).' },
      { name: 'write', type: 'boolean', description: 'Also write the whole map to .fellow/intelligence.json.' },
    ],
    async run(context) {
      const project = await loadProject(context.root)
      const only = context.flags.module === undefined ? null : String(context.flags.module)
      if (only !== null && !project.modules.some((module) => module.id === only)) {
        throw new UsageError(`Unknown module "${only}". Modules: ${project.modules.map((module) => module.id).join(', ') || 'none'}.`)
      }
      const { code, reason } = await systemCode(project)
      const { operations } = await declaredOperations(context.root)
      const intel = { ...buildIntelligence(project), ...(operations && { operations }), system: code && systemMap(project, code), ...(!code && { systemNotRead: reason }) }
      if (context.flags.write) {
        mkdirSync(join(context.root, '.fellow'), { recursive: true })
        writeFileSync(join(context.root, '.fellow', 'intelligence.json'), `${JSON.stringify(intel, null, 2)}\n`)
      }
      if (only !== null) {
        intel.modules = intel.modules.filter((module) => module.id === only)
        intel.system = intel.system?.filter((entry) => entry.module === only) ?? null
      }
      const { diagnostics, ...data } = intel
      const entries = (module: string) => (intel.system ?? []).filter((entry) => entry.module === module && entry.reads.length + entry.writes.length + entry.starts.length > 0)
      const does = (verb: string, names: string[]) => (names.length > 0 ? [`${verb} ${names.join(', ')}`] : [])
      const stackSummary = `${paint.bold('stack')}  ${intel.stack.blueprint.template} (${intel.stack.source}) · frontend:${intel.stack.blueprint.answers.frontend} · db:${intel.stack.blueprint.answers.database} · tenancy:${intel.stack.blueprint.answers.tenancy} · deploy:${intel.stack.blueprint.deploy.target}`
      const modulesText = intel.modules
        .map((module) =>
          [
            `${paint.bold(module.id)}@${module.version ?? '?'}  ${paint.dim(module.dir)}`,
            ...module.routes.map((route) => `  ${route.method.padEnd(6)} ${route.path}  ${paint.dim(`${route.id} · ${accessLabel(route.access)} · tenant:${route.tenant}`)}`),
            ...module.pages.map((page) => `  PAGE   ${page.path}  ${paint.dim(`${page.id} · ${page.component} · ${accessLabel(page.access)}`)}`),
            ...module.entities.map((entity) => `  entity ${entity.name} → ${entity.table}${entity.search ? `, searched by ${entity.search.join(', ')}` : ''}`),
            ...module.policies.map((policy) => `  policy ${policy.name}: ${policy.abilities.join(', ')}`),
            ...Object.keys(module.roles).map((role) => `  role   ${role}`),
            ...module.events.map((event) => `  event  ${event.name}@${event.version}`),
            ...entries(module.id).map((entry) => `  ${entry.name}: ${[...does('reads', entry.reads), ...does('writes', entry.writes), ...does('starts', entry.starts.map((item) => item.name))].join('; ')}`),
          ].join('\n'),
        )
        .join('\n\n')
      return {
        data,
        diagnostics,
        text: [stackSummary, modulesText || 'No modules.', ...(code ? [] : [paint.dim(`Not read: what each route reaches, because ${reason}.`)])].join('\n\n'),
      }
    },
  },
  {
    name: 'openapi',
    summary: 'Print the OpenAPI 3.2.1 document derived from the route contracts.',
    usage: 'fellow openapi',
    async run(context) {
      const project = await loadProject(context.root)
      const pkg = readPackageJson(context.root)
      const document = buildOpenApi(project, { title: pkg.name ?? 'Fellow application', version: pkg.version ?? '0.0.0' })
      return { data: document, text: JSON.stringify(document, null, 2) }
    },
  },
  {
    name: 'knowledge',
    summary: 'Print what the application knows about itself (docs/ and the contracts) as Markdown sections.',
    usage: 'fellow knowledge [--source docs|contracts]',
    options: [{ name: 'source', type: 'string', description: 'Only one source: docs or contracts. Default: both.' }],
    async run(context) {
      const source = context.flags.source as string | undefined
      if (source !== undefined && source !== 'docs' && source !== 'contracts') throw new UsageError('--source must be docs or contracts.')
      const project = await loadProject(context.root)
      const parts = buildKnowledge(project)
      const sources: KnowledgeSource[] = source ? [source] : ['docs', 'contracts']
      const text = knowledgeText(parts, sources)
      const sections = text.split(/\n(?=## )/).slice(1).map((section) => ({ title: section.slice(3, section.indexOf('\n') === -1 ? undefined : section.indexOf('\n')).trim(), body: section.replace(/^## .+\n?/, '').trim() }))
      return { data: { title: parts.title, sources, sections }, text }
    },
  },
  {
    name: 'module:validate',
    summary: 'Validate a single module against the architecture rules.',
    usage: 'fellow module:validate <id>',
    async run(context) {
      const id = requireArg(context, 0, 'id')
      const project = await loadProject(context.root)
      if (!project.modules.some((module) => module.id === id)) throw new UsageError(`Module "${id}" not found.`)
      const diagnostics = validateProject(project).filter((d) => d.module === id)
      return { exitCode: hasErrors(diagnostics) ? EXIT.FAILED : EXIT.OK, data: { module: id }, diagnostics, text: renderDiagnostics(diagnostics) || paint.green(`Module "${id}" is valid.`) }
    },
  },
  {
    name: 'module:graph',
    summary: 'Show the module dependency graph and load order.',
    usage: 'fellow module:graph',
    async run(context) {
      const project = await loadProject(context.root)
      const { ordered, cycles } = sortModules(project.modules)
      const nodes = project.modules.map((module) => ({ id: module.id, version: module.manifest?.version ?? null, dependencies: module.manifest?.dependencies ?? {} }))
      return {
        exitCode: cycles.length > 0 ? EXIT.FAILED : EXIT.OK,
        data: { nodes, order: ordered.map((module) => module.id), cycles },
        text: nodes.map((node) => `${node.id}@${node.version ?? '?'}${Object.keys(node.dependencies).length ? ` → ${Object.keys(node.dependencies).join(', ')}` : ''}`).join('\n') || 'No modules.',
      }
    },
  },
  {
    name: 'token',
    summary: 'Issue a short-lived access token for local development and manual testing.',
    usage: 'fellow token --tenant <uuid> [--subject dev] [--permission a.b.c,d.e.f] [--role mod.admin] [--expires 1h]',
    options: [
      { name: 'tenant', type: 'string', description: 'Tenant id (uuid) to bind the token to.' },
      { name: 'subject', type: 'string', description: 'Subject. Default: dev.' },
      { name: 'permission', type: 'string', multiple: true, description: 'Permissions, comma-separated or repeated.' },
      { name: 'role', type: 'string', multiple: true, description: 'Roles, comma-separated or repeated (expanded into permissions by the server).' },
      { name: 'expires', type: 'string', description: 'Lifetime, e.g. 15m, 1h. Default: 1h.' },
    ],
    mutates: true,
    async run(context) {
      if (isProduction()) return environmentFailure('FW-ENV-003', '`fellow token` is disabled in production.', 'Issue tokens through your identity provider.')
      const identity = {
        subject: String(context.flags.subject ?? 'dev'),
        tenantId: context.flags.tenant ? String(context.flags.tenant) : null,
        permissions: String(context.flags.permission ?? '').split(',').map((value) => value.trim()).filter(Boolean),
        roles: String(context.flags.role ?? '').split(',').map((value) => value.trim()).filter(Boolean),
      }
      const token = await signToken(identity, { expiresIn: String(context.flags.expires ?? '1h') })
      return { data: { token, identity }, text: token }
    },
  },
  {
    name: 'dev',
    summary: 'Start the development server: Nitro and the Fellow module server on Bun, with state-preserving HMR.',
    usage: 'fellow dev [--port 3000] [--host localhost] [--allow app.test,192.168.1.0/24] [--no-hmr]',
    options: [
      { name: 'port', type: 'string', description: 'Port. Default: PORT or 3000.' },
      { name: 'host', type: 'string', description: 'Hostname. Default: localhost.' },
      { name: 'allow', type: 'string', description: 'Host names, IP addresses or CIDR ranges the server answers besides this computer, separated by commas (a name in the hosts file, a phone; for a proxy on this computer, its public name and 127.0.0.1).' },
      { name: 'no-hmr', type: 'boolean', description: 'Reload the page on every change instead of hot updates.' },
    ],
    async run(context) {
      const port = parsePort(context.flags.port ?? process.env.PORT, 3000, context.flags.port !== undefined ? '--port' : 'PORT')
      const hostname = String(context.flags.host ?? 'localhost')
      const allow = String(context.flags.allow ?? '').split(',').map((entry) => entry.trim()).filter(Boolean)
      const address = allow.find((entry) => entry.includes('://'))
      if (address) throw new UsageError(`--allow takes host names and IP addresses, not addresses like "${address}".`)
      // In a process of its own: this one lives longer than what the files say, and never runs them.
      const refreshClientTypes = async (signal?: AbortSignal) => {
        await Bun.spawn([process.execPath, join(import.meta.dir, 'bin.ts'), 'types', '--cwd', context.root], { cwd: context.root, stdin: 'ignore', stdout: 'ignore', stderr: 'ignore', timeout: 15_000, killSignal: 'SIGKILL', signal, env: { ...process.env, FELLOW_NO_LOG: '1' } }).exited
      }
      const [{ startDev }] = await Promise.all([import('@fellowframework/build'), refreshClientTypes()])
      let dev: Awaited<ReturnType<typeof startDev>>
      try {
        dev = await startDev(context.root, {
          port,
          hostname,
          allow,
          hmr: !context.flags['no-hmr'],
          log: context.json ? (line) => console.error(`[fellow] ${line}`) : undefined,
          onRoutesChanged: refreshClientTypes,
          onPagesChanged: () => refreshClientTypes(),
        })
      } catch (cause) {
        const failed = listenFailure(cause, { command: 'fellow dev', hostname, port })
        if (failed) return failed
        throw cause
      }
      await new Promise<void>((done) => {
        for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => done())
      })
      await dev.close()
      return { data: { url: dev.url }, text: 'Dev server stopped.' }
    },
  },
  {
    name: 'dev:status',
    summary: 'Inspect the running `fellow dev` server: health, rebuilds, HMR updates and recent bundling/browser errors.',
    usage: 'fellow dev:status [--errors] [--limit 50]',
    options: [
      { name: 'errors', type: 'boolean', description: 'Only return recent errors.' },
      { name: 'limit', type: 'string', description: 'Maximum events/errors to return. Default: 50.' },
    ],
    async run(context) {
      const { readDevState } = await import('@fellowframework/build')
      const limit = Math.max(1, Math.min(200, Number(context.flags.limit ?? 50) || 50))
      const errorsOnly = Boolean(context.flags.errors)
      const snapshot = await readDevState(context.root)
      if (!snapshot.running || !snapshot.state) {
        const message = snapshot.stale
          ? 'Dev server is not running (found stale .fellow/dev-state.json from an exited process). Start it with `fellow dev`.'
          : 'Dev server is not running. Start it with `fellow dev`.'
        return {
          data: { running: false, stale: snapshot.stale, url: null, pid: null, errorCount: 0, errors: [], events: [] },
          text: message,
        }
      }
      const { state } = snapshot
      const errors = state.errors.slice(-limit)
      const events = errorsOnly ? [] : state.events.slice(-limit)
      const lines = [
        `${paint.green('running')}  ${paint.bold(state.url)}  ${paint.dim(`pid ${state.pid} · hmr:${state.hmr ? 'on' : 'off'} · rebuilds:${state.rebuilds} · hmr:${state.hotUpdates}`)}`,
        ...(errors.length
          ? ['', paint.red(`Errors (${state.errors.length}):`), ...errors.map((e) => `  ${e.at} [${e.kind}] ${e.file ? `${e.file}: ` : ''}${e.message}`)]
          : ['', paint.green('No dev errors recorded.')]),
        ...(!errorsOnly && events.length
          ? ['', paint.dim(`Recent events (${events.length}/${state.events.length}):`), ...events.slice(-10).map((e) => `  ${e.at} [${e.kind}] ${e.message}`)]
          : []),
      ]
      return {
        data: {
          running: true,
          stale: false,
          pid: state.pid,
          url: state.url,
          modulePort: state.modulePort,
          startedAt: state.startedAt,
          updatedAt: state.updatedAt,
          hmr: state.hmr,
          clientReady: state.clientReady,
          serverReady: state.serverReady,
          rebuilds: state.rebuilds,
          hotUpdates: state.hotUpdates,
          errorCount: state.errors.length,
          errors,
          events,
        },
        text: lines.join('\n'),
      }
    },
  },
  {
    name: 'schema',
    summary: 'Read-only PostgreSQL 19 catalog introspection: tables, columns, indexes, foreign keys and row-level security policies.',
    usage: 'fellow schema [--table <name>]',
    options: [
      { name: 'table', type: 'string', description: 'Inspect a single table.' },
    ],
    async run(context) {
      const table = context.flags.table ? String(context.flags.table) : undefined
      if (table && !/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(table)) throw new UsageError(`Invalid table name "${table}".`)
      let env: ReturnType<typeof getEnv>
      try {
        env = getEnv()
      } catch (cause) {
        return environmentFailure('FW-ENV-001', (cause as Error).message, 'Fix environment variables in .env.')
      }
      if (!env.DATABASE_URL) {
        return environmentFailure('FW-ENV-001', 'DATABASE_URL is not set.', 'Set DATABASE_URL in .env to inspect the PostgreSQL 19 schema.')
      }
      const project = await loadProject(context.root)
      try {
        const report = await databaseSchemaReport(project, { table })
        const lines = [
          `${paint.bold(`PostgreSQL ${report.serverVersion}`)} · schema ${paint.cyan(report.schema)} · role "${report.role}"${report.bypassesRls ? paint.red(' (BYPASSES RLS!)') : paint.green(' (RLS enforced)')}`,
          `${report.summary.tables} table(s) · ${report.summary.tenantTables} tenant-isolated · ${report.summary.globalTables} global${report.summary.unprotected.length ? paint.red(` · unprotected: ${report.summary.unprotected.join(', ')}`) : ''}`,
          ...report.tables.map((entry) => {
            const badge = entry.global ? paint.dim('global') : entry.hasTenantId ? (entry.rls.ok ? paint.green('rls:ok') : paint.red('rls:UNPROTECTED')) : paint.dim('no-tenant')
            const cols = entry.columns.map((c) => `${c.name}:${c.type}${c.primaryKey ? ' pk' : ''}${c.nullable ? '?' : ''}`).join(', ')
            const policies = entry.rls.policies.map((p) => `    policy ${p.name} (${p.command}) USING (${p.using ?? 'true'})`).join('\n')
            return `\n${paint.bold(entry.name)}  [${badge}]  ${paint.dim(`${entry.columns.length} cols · ${entry.indexes.length} idx · ${entry.foreignKeys.length} fk · ${entry.rls.policies.length} rls`)}\n  ${cols}${policies ? `\n${policies}` : ''}`
          }),
        ]
        return { data: report, text: lines.join('\n') }
      } catch (cause) {
        const message = (cause as Error).message
        if (table && message.includes('does not exist in schema')) throw new UsageError(message)
        return environmentFailure('FW-ENV-001', `Cannot inspect database schema: ${message}`, 'Run `fellow doctor` to verify PostgreSQL connectivity.')
      } finally {
        await closeDb()
      }
    },
  },
  {
    name: 'build',
    summary: 'Build for production as a native Bun AOT executable (default, .output/aot/), a Bun server (.output/, --profile production), a JIT executable (--profile compiled), or static files (--preset static).',
    usage: 'fellow build [--profile aot|production|compiled] [--trim] [--target bun-linux-x64] [--preset bun|static] [--sourcemap none|external|linked]',
    options: [
      { name: 'profile', type: 'string', description: 'aot (default: single executable compiled to machine code ahead of time, experimental in Bun 1.5), production (.output/ run by Bun), or compiled (single JIT executable, experimental).' },
      { name: 'trim', type: 'boolean', description: 'With --profile aot or compiled: remove the Bun and Node.js APIs the application never calls (smaller executable, experimental; ignores bunfig.toml).' },
      { name: 'target', type: 'string', description: 'Executable target for --profile compiled, e.g. bun-linux-x64. Not available with --profile aot.' },
      { name: 'preset', type: 'string', description: 'Nitro preset. Default: bun. static: public pages as HTML files in .output/public, no server.' },
      { name: 'sourcemap', type: 'string', description: 'Client source maps in production: none (default), external, or linked.' },
    ],
    async run(context) {
      const explicitProfile = context.flags.profile !== undefined
      const profile = String(context.flags.profile ?? 'aot')
      const target = context.flags.target ? String(context.flags.target) : undefined
      const preset = context.flags.preset ? String(context.flags.preset) : undefined
      const sourcemap = context.flags.sourcemap ? String(context.flags.sourcemap) : undefined
      if (!['aot', 'production', 'compiled'].includes(profile)) throw new UsageError(`Unknown profile "${profile}". Profiles: aot, production, compiled.`)
      const trim = context.flags.trim === true
      const compilePreset = preset === undefined || preset === 'bun'
      if (profile === 'aot' && target && (explicitProfile || compilePreset)) {
        throw new UsageError('--target is not available with --profile aot: the ahead-of-time compiler builds only for the platform it runs on. Use --profile compiled to cross-compile.')
      }
      if (trim && profile === 'production') throw new UsageError('--trim needs --profile aot or --profile compiled.')
      if (sourcemap && !['none', 'external', 'linked'].includes(sourcemap)) {
        throw new UsageError(`Unknown sourcemap "${sourcemap}". Expected: none, external, linked.`)
      }
      const project = await loadProject(context.root)
      writeClientTypes(context, project)
      const access = accessState(project)
      // A module that did not load has no roles or routes to compare with what was approved.
      const unread = access.locked ? project.diagnostics.filter((d) => d.severity === 'error') : []
      const unapproved = [...unread, ...accessDiagnostics(access, 'error')]
      // It refuses at the end, so whoever ran it learns whether the application builds; nothing that could be shipped stays.
      const finished = (result: CommandResult): CommandResult => {
        if (unapproved.length === 0) return result
        rmSync(join(context.root, '.output'), { recursive: true, force: true })
        return {
          exitCode: EXIT.FAILED,
          data: { builds: true, output: null },
          diagnostics: unapproved,
          text: `${renderDiagnostics(unapproved)}\n\nThe application builds, and .output/ was removed: a person approves who may do what before it is shipped (\`fellow docs auth\`).`,
        }
      }
      const { buildApp } = await import('@fellowframework/build')
      try {
        await buildApp(context.root, {
          preset,
          sourcemap: sourcemap as 'none' | 'external' | 'linked' | undefined,
          logLevel: context.json ? 1 : 3,
        })
      } catch (cause) {
        const message = cause instanceof Error ? cause.message : String(cause)
        return { exitCode: EXIT.FAILED, data: { output: '.output' }, diagnostics: [{ id: 'FW-BUILD-001', severity: 'error', rule: 'build-succeeds', message: message.slice(0, 4000) }] }
      }
      if (preset === 'static') return finished({ data: { profile: 'static', output: '.output/public' }, text: 'Built .output/public/: static files for any static host, no server.' })
      if (profile === 'production' || (!explicitProfile && !compilePreset)) {
        return finished({ data: { profile: 'production', output: '.output', start: 'bun .output/server/index.mjs' }, text: 'Built .output/. Start: bun .output/server/index.mjs' })
      }
      const name = readPackageJson(context.root).name?.replace(/[^\w.-]/g, '-') || 'fellow-app'
      const compiled = await compileOutput(context.root, name, { target, aot: profile === 'aot', trim })
      const executable = relative(context.root, compiled.executable)
      const dir = relative(context.root, join(compiled.executable, '..'))
      return finished({
        data: { profile, executable, bytes: compiled.bytes, assets: compiled.assets, start: `./${executable}` },
        text: `Built ${executable} (${(compiled.bytes / 1024 / 1024).toFixed(1)} MB, ${compiled.assets} asset(s) in ${relative(context.root, join(compiled.executable, '..', 'public'))}).\nShip the whole ${dir} directory. Start: ./${executable}`,
      })
    },
  },
]
