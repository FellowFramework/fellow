import { AsyncLocalStorage } from 'node:async_hooks'
import { appendFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { McpServer } from '@modelcontextprotocol/server'
import { serveStdio } from '@modelcontextprotocol/server/stdio'
import { FELLOW_VERSION, redact as hide, z } from '@fellowframework/core'
import type { Subprocess } from 'bun'
import { EXIT, type Command } from '../runtime'
import { listSkills, readSkill } from './skills'
import { TypeApiUnavailable, openTypes, type TypeService } from './types'

const BIN = join(import.meta.dir, '..', 'bin.ts')

/** Options agents may never pass through MCP: they bypass review or need a human. */
const FORBIDDEN_OPTIONS = new Set(['force', 'allow-destructive', 'json', 'pretty', 'cwd'])

/** A tool call that runs longer is stopped with its whole process tree (tests, tsc). */
const DEFAULT_TIMEOUT_MS = 600_000
/** Longer results are replaced by a JSON envelope with a preview: clients cap tool output (often ~25k tokens). */
const DEFAULT_MAX_CHARS = 80_000
/** How much of stderr a failed call returns. */
const STDERR_TAIL = 2_000

const positiveNumber = (value: string | undefined, fallback: number) => {
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback
}

/** Credentials in URLs (`postgres://user:secret@host`) never leave the server in an error. */
export const redact = (text: string) => text.replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, '$1***@')

/** What the log keeps of a text: hidden first, because a cut in the middle of a credential would leave what identifies it out. */
const hidden = (text: string, size: number) => String(hide(text)).slice(0, size)

const tailOf = (text: string, size: number) => (text.length > size ? `…${text.slice(-size)}` : text)

/** How to ask for less when a tool's result is cut. */
const NARROW: Record<string, string> = {
  fellow_intel: 'Pass `module` to get one module at a time.',
  fellow_context: 'Lower `budget` or `limit`, or use more specific terms.',
  fellow_knowledge: 'Pass `source` (docs or contracts).',
  fellow_docs: 'Pass a `topic`; without one, the tool lists topics.',
  fellow_errors: 'Lower `hours`.',
  fellow_dev_status: 'Lower `limit` or pass `errorsOnly: true`.',
  fellow_schema: 'Pass `table` to inspect one table at a time.',
  fellow_types: 'Pass `symbol`, or `files` to check only some files.',
  fellow_simulate: 'Simulate fewer files at once or pass `noTypes: true`.',
  fellow_db_explain: 'Simplify the query or explain one subquery at a time.',
  fellow_db_query: 'Lower `limit` or project fewer columns.',
}

interface RunOptions {
  /** Free text (queries, requests, ids): passed after `--`, so it can never be read as an option. */
  text?: string[]
  signal?: AbortSignal
}

/**
 * MCP server over stdio. Every tool maps to a CLI command with a narrow, explicit input schema.
 * Tools run the CLI in a subprocess of its own process group (stdout stays reserved for the protocol),
 * stopped on timeout or cancellation, and every call is logged to `.fellow/logs/mcp.jsonl`, also the ones refused before
 * a command runs.
 * Approvals, tokens, destructive migrations and forced overwrites are not exposed.
 */
export async function startMcpServer(root: string, commands: Command[]): Promise<void> {
  const logDir = join(root, '.fellow', 'logs')
  const timeoutMs = positiveNumber(process.env.FELLOW_MCP_TIMEOUT_MS, DEFAULT_TIMEOUT_MS)
  const maxChars = positiveNumber(process.env.FELLOW_MCP_MAX_CHARS, DEFAULT_MAX_CHARS)
  const running = new Set<Subprocess>()

  /** The call being answered, and whether it already wrote its line in the log. */
  const answering = new AsyncLocalStorage<{ logged: boolean }>()
  const record = (tool: string, started: number, entry: { args: string[]; exitCode: number; stopped?: string; refused?: string }) => {
    const call = answering.getStore()
    if (call) call.logged = true
    const { args, exitCode, ...rest } = entry
    try {
      mkdirSync(logDir, { recursive: true })
      appendFileSync(join(logDir, 'mcp.jsonl'), `${JSON.stringify(hide({ at: new Date().toISOString(), tool, args, exitCode, ms: Math.round(performance.now() - started), ...rest }))}\n`)
    } catch {
      // Logging must never break a tool call.
    }
  }
  type Answer = { content?: { text?: string }[] }
  type CallHandler = (request: { params: { name: string } }, context: unknown) => Answer | Promise<Answer>
  /** The SDK answers some calls by itself: a tool that does not exist, arguments that are not the ones of the tool. Those are calls too. */
  const seen = (handler: CallHandler): CallHandler => (request, context) => {
    const call = { logged: false }
    const started = performance.now()
    const refused = (why = '') => {
      if (!call.logged) record(hidden(request.params.name, 100), started, { args: [], exitCode: EXIT.USAGE, refused: hidden(why, 500) })
    }
    return answering.run(call, async () => {
      try {
        const answer = await handler(request, context)
        refused(answer.content?.[0]?.text)
        return answer
      } catch (cause) {
        refused((cause as Error).message)
        throw cause
      }
    })
  }

  // One TypeScript compiler for the life of the server: the first call opens the project, the next ones reuse it.
  let types: Promise<TypeService> | undefined
  const inProject = z.string().min(1).refine((file) => !file.startsWith('/') && !file.split(/[\\/]/).includes('..'), 'Paths are relative to the project root and stay inside it.')
  const runTypes = async (input: { action: 'check' | 'inspect'; files?: string[]; proposed?: { file: string; text: string }[]; file?: string; symbol?: string; references?: boolean; full?: boolean }) => {
    const started = performance.now()
    let parsed: Record<string, unknown>
    if (input.action === 'inspect' && !input.file) {
      const message = 'action=inspect needs `file`.'
      parsed = { ok: false, command: 'types', exitCode: EXIT.USAGE, data: null, diagnostics: [{ id: 'FW-CLI-001', severity: 'error', rule: 'usage', message }] }
      record('fellow_types', started, { args: [input.action], exitCode: EXIT.USAGE, refused: message })
      return { content: [{ type: 'text' as const, text: JSON.stringify(parsed) }], structuredContent: parsed, isError: true }
    }
    try {
      const work = (async () => {
        const service = await (types ??= openTypes(root))
        if (input.action === 'inspect') {
          return { data: await service.inspect(input.file!, { symbol: input.symbol, references: input.references, full: input.full }), diagnostics: [] as unknown[] }
        }
        const { diagnostics, ...data } = await service.check({ files: input.files, proposed: input.proposed })
        return { data, diagnostics }
      })()
      const result = await Promise.race([work, new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`The call ran longer than ${timeoutMs} ms and was stopped.`)), timeoutMs).unref())])
      parsed = { ok: result.diagnostics.length === 0, command: 'types', exitCode: result.diagnostics.length === 0 ? 0 : 1, data: result.data, diagnostics: result.diagnostics }
    } catch (cause) {
      // A compiler that failed is not reused: the next call opens a new one.
      const broken = types
      types = undefined
      void broken?.then((service) => service.close()).catch(() => undefined)
      const diagnostic = cause instanceof TypeApiUnavailable ? cause.diagnostic : { id: 'FW-MCP-001', severity: 'error', rule: 'mcp', message: redact((cause as Error).message) }
      parsed = { ok: false, command: 'types', exitCode: 3, data: null, diagnostics: [diagnostic] }
    }
    const args = [input.action, ...(input.file ? [input.file] : []), ...(input.files ?? []), ...(input.proposed ?? []).map((entry) => `proposed:${entry.file}`)]
    record('fellow_types', started, { args, exitCode: Number(parsed.exitCode) })
    let body = JSON.stringify(parsed)
    if (body.length > maxChars) {
      body = truncate(body, 'types', 'fellow_types', maxChars)
      parsed = JSON.parse(body) as Record<string, unknown>
    }
    return { content: [{ type: 'text' as const, text: body }], structuredContent: parsed, isError: parsed.exitCode !== 0 }
  }

  // The child leads its own process group, so killing the group also stops what it started.
  const stop = (child: Subprocess) => {
    const signal = (name: NodeJS.Signals) => {
      try {
        process.kill(-child.pid, name)
      } catch {
        // Already gone.
      }
    }
    signal('SIGTERM')
    setTimeout(() => signal('SIGKILL'), 2_000).unref()
  }

  const run = async (tool: string, args: string[], options: RunOptions = {}) => {
    const started = performance.now()
    const text = options.text ?? []
    const child = Bun.spawn(['bun', BIN, '--json', '--cwd', root, ...args, ...(text.length ? ['--', ...text] : [])], {
      cwd: root,
      stdout: 'pipe',
      stderr: 'pipe',
      stdin: 'ignore',
      detached: true,
      env: { ...process.env, FELLOW_INVOKER: 'mcp' },
    })
    running.add(child)
    // Set from the timer or the abort listener; the cast keeps TypeScript from narrowing it to null.
    let stopped = null as 'timeout' | 'cancelled' | null
    const timer = setTimeout(() => {
      stopped = 'timeout'
      stop(child)
    }, timeoutMs)
    const onAbort = () => {
      stopped ??= 'cancelled'
      stop(child)
    }
    if (options.signal?.aborted) onAbort()
    else options.signal?.addEventListener('abort', onAbort, { once: true })
    const [stdout, stderr] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()])
    const exitCode = await child.exited
    clearTimeout(timer)
    options.signal?.removeEventListener('abort', onAbort)
    running.delete(child)
    record(tool, started, { args, exitCode, ...(stopped ? { stopped } : {}) })

    const command = args[0] ?? tool
    let body = stdout.trim()
    let parsed: Record<string, unknown> | null = null
    if (stopped) {
      const message = stopped === 'timeout' ? `The call ran longer than ${timeoutMs} ms and was stopped.` : 'The call was cancelled by the client and stopped.'
      const suggestion = stopped === 'timeout' ? 'Narrow it (a module, a file, fewer tests) or raise FELLOW_MCP_TIMEOUT_MS where the server is started.' : undefined
      parsed = { ok: false, command, exitCode: 3, data: null, diagnostics: [{ id: 'FW-MCP-001', severity: 'error', rule: 'mcp', message, suggestion }] }
      body = JSON.stringify(parsed)
    } else {
      parsed = parseJson(body)
      if (!parsed) {
        // The CLI failed before writing its JSON result: return what it printed, without credentials.
        parsed = { ok: false, command, exitCode, data: null, diagnostics: [], output: body ? redact(tailOf(body, STDERR_TAIL)) : undefined, stderr: stderr.trim() ? redact(tailOf(stderr.trim(), STDERR_TAIL)) : undefined }
      }
      // Without indentation: a map or a schema takes about 45% less text, a short answer about the same.
      body = JSON.stringify(parsed)
    }
    if (body.length > maxChars) {
      body = truncate(body, command, tool, maxChars)
      parsed = JSON.parse(body) as Record<string, unknown>
    }
    // The same object twice: as text for clients that read text, and structured for those that read RESULT.
    return { content: [{ type: 'text' as const, text: body }], structuredContent: parsed, isError: stopped !== null || exitCode !== 0 }
  }

  // Annotations describe effects to the client: tests and checks may write to the test database.
  const readOnly = { readOnlyHint: true, openWorldHint: false }
  const writesFiles = { readOnlyHint: false, destructiveHint: false, openWorldHint: false }
  const generators = commands.filter((command) => command.name.startsWith('make:'))
  const toFlags = (options: Record<string, string | boolean> = {}, allowed: Set<string>) =>
    Object.entries(options).flatMap(([name, value]) => {
      if (FORBIDDEN_OPTIONS.has(name) || !allowed.has(name)) throw new Error(`Option --${name} is not allowed here.`)
      return value === true ? [`--${name}`] : value === false ? [] : [`--${name}`, String(value)]
    })
  const positional = z.array(z.string().regex(/^[^-]/, 'Arguments may not start with "-"; use options.')).default([])
  const tool = { outputSchema: RESULT }

  // One server per connection: serveStdio asks the factory once and pins that instance.
  const createServer = () => {
    const server = new McpServer({ name: 'fellow', version: FELLOW_VERSION })
    // One place sees every call, whoever answers it.
    const handle = server.server.setRequestHandler.bind(server.server) as (method: string, ...rest: unknown[]) => void
    server.server.setRequestHandler = ((method: string, ...rest: unknown[]) =>
      handle(method, ...(method === 'tools/call' ? [seen(rest[0] as CallHandler)] : rest))) as typeof server.server.setRequestHandler

    server.registerTool(
      'fellow_intel',
      {
        title: 'Project map',
        description: 'Active stack, modules, routes, pages, schemas, permissions, roles, entities, events, tables and tests of the application, and in `system` what each route, page, schedule, job and workflow reads, writes and starts. In a large application, pass module to get one module at a time.',
        inputSchema: z.object({ module: z.string().regex(/^[a-z][a-z0-9_-]*$/).optional() }),
        annotations: readOnly,
        ...tool,
      },
      ({ module }, ctx) => run('fellow_intel', ['intel', ...(module ? ['--module', module] : [])], { signal: ctx.mcpReq.signal }),
    )
    server.registerTool(
      'fellow_plan_stack',
      {
        title: 'Plan or evolve stack',
        description:
          'Interactive Fellow Stack Advisor. Pass partial answers (kind, frontend, database, tenancy, auth, cache, storage, notifications, operations, ask, deploy, scale) to receive plain-language follow-up questions, FW-STACK-* validation diagnostics, a complete StackBlueprint and (inside an existing project) an incremental evolution diff.',
        inputSchema: z.object({
          answers: z.record(z.string(), z.unknown()).optional(),
          useDefaults: z.boolean().default(false),
          fresh: z.boolean().default(false),
        }),
        annotations: readOnly,
        ...tool,
      },
      ({ answers, useDefaults, fresh }, ctx) =>
        run(
          'fellow_plan_stack',
          [
            'stack',
            ...(answers ? ['--answers', JSON.stringify(answers)] : []),
            ...(useDefaults ? ['--defaults'] : []),
            ...(fresh ? ['--fresh'] : []),
          ],
          { signal: ctx.mcpReq.signal },
        ),
    )
    server.registerTool(
      'fellow_context',
      {
        title: 'Find context',
        description: 'Ranked search over contracts, code, migrations, tests, docs and decisions. With pack=true, returns excerpts with their origin (file, lines, hash), cut to a token budget.',
        inputSchema: z.object({ query: z.string().min(2), pack: z.boolean().default(false), budget: z.number().int().min(500).max(50000).optional(), limit: z.number().int().min(1).max(50).optional() }),
        annotations: readOnly,
        ...tool,
      },
      ({ query, pack, budget, limit }, ctx) =>
        run('fellow_context', ['context', ...(pack ? ['--pack'] : []), ...(budget ? ['--budget', String(budget)] : []), ...(limit ? ['--limit', String(limit)] : [])], { text: [query], signal: ctx.mcpReq.signal }),
    )
    server.registerTool('fellow_docs', { title: 'Framework docs', description: 'Documentation of the installed Fellow version. Without topic, lists topics.', inputSchema: z.object({ topic: z.string().optional() }), annotations: readOnly, ...tool }, ({ topic }, ctx) =>
      run('fellow_docs', ['docs'], { text: topic ? [topic] : [], signal: ctx.mcpReq.signal }),
    )
    server.registerTool(
      'fellow_knowledge',
      { title: 'Application knowledge', description: 'What the application says about itself, as titled sections: its docs/ folder and, from the contracts, every route and page with who may use it, inputs and outputs.', inputSchema: z.object({ source: z.enum(['docs', 'contracts']).optional() }), annotations: readOnly, ...tool },
      ({ source }, ctx) => run('fellow_knowledge', ['knowledge', ...(source ? ['--source', source] : [])], { signal: ctx.mcpReq.signal }),
    )
    server.registerTool('fellow_doctor', { title: 'Environment', description: 'Diagnose runtime, configuration, database, tenant isolation and migrations.', inputSchema: z.object({}), annotations: readOnly, ...tool }, (_args, ctx) => run('fellow_doctor', ['doctor'], { signal: ctx.mcpReq.signal }))
    server.registerTool(
      'fellow_check',
      { title: 'Check', description: 'Architecture Validator, type checker, the code against the database (queries PostgreSQL refuses, row types that promise other columns, routes that reach a tenant table without a tenant, waiting jobs without code) and optionally tests (which use the test database). `data.system.notVerified` says what was left out and why. Pass affected=true with tests=true to run only affected tests, and aot=true to run them as machine code, as production does. Exit 1 = problems, 3 = environment not ready.', inputSchema: z.object({ tests: z.boolean().default(false), affected: z.boolean().default(false), aot: z.boolean().default(false), strict: z.boolean().default(false) }), annotations: writesFiles, ...tool },
      ({ tests, affected, aot, strict }, ctx) => run('fellow_check', ['check', ...(tests ? ['--tests'] : []), ...(tests && affected ? ['--affected'] : []), ...(tests && aot ? ['--aot'] : []), ...(strict ? ['--strict'] : [])], { signal: ctx.mcpReq.signal }),
    )
    server.registerTool(
      'fellow_types',
      {
        title: 'Types',
        description:
          'The TypeScript compiler, kept open: answers in milliseconds after the first call. action=check: type errors of the project, or only of `files`; with `proposed` (file and full text), checks contents that are NOT written yet, so an edit can be tried before it is made, including what it breaks in other files. action=inspect: what `file` exports, with resolved types, the shapes a route accepts and returns, docs and, with references=true, every place each symbol is used. Needs TypeScript 7.1+ in the application.',
        inputSchema: z.object({
          action: z.enum(['check', 'inspect']).default('check'),
          files: z.array(inProject).max(200).optional(),
          proposed: z.array(z.object({ file: inProject, text: z.string().max(400_000) })).max(20).optional(),
          file: inProject.optional(),
          symbol: z.string().regex(/^[A-Za-z_$][\w$]*$/).optional(),
          references: z.boolean().default(false),
          full: z.boolean().default(false),
        }),
        annotations: readOnly,
        ...tool,
      },
      (input) => runTypes(input),
    )
    server.registerTool(
      'fellow_test',
      {
        title: 'Run tests',
        description: 'Run tests with a structured report. affected: tests of changed modules and their dependents. failed: rerun the last failures. aot: as machine code, as production runs. Tests use the test database.',
        inputSchema: z.object({ affected: z.boolean().default(false), failed: z.boolean().default(false), aot: z.boolean().default(false), task: z.string().optional(), files: positional }),
        annotations: writesFiles,
        ...tool,
      },
      ({ affected, failed, aot, task, files }, ctx) =>
        run('fellow_test', ['test', ...(affected ? ['--affected'] : []), ...(failed ? ['--failed'] : []), ...(aot ? ['--aot'] : []), ...(task ? ['--task', task] : [])], { text: files, signal: ctx.mcpReq.signal }),
    )
    server.registerTool(
      'fellow_generate',
      {
        title: 'Generate code',
        description: `Run a generator. Without apply=true it only returns the plan. Generators: ${generators.map((command) => `${command.name} (${command.usage})`).join('; ')}`,
        inputSchema: z.object({ generator: z.enum(generators.map((command) => command.name) as [string, ...string[]]), args: positional, options: z.record(z.string(), z.union([z.string(), z.boolean()])).optional(), apply: z.boolean().default(false) }),
        annotations: { ...writesFiles, idempotentHint: true },
        ...tool,
      },
      ({ generator, args, options, apply }, ctx) => {
        const command = generators.find((entry) => entry.name === generator)!
        const flags = toFlags(options, new Set((command.options ?? []).map((option) => option.name)))
        return run('fellow_generate', [generator, ...flags, ...(apply ? [] : ['--dry-run'])], { text: args, signal: ctx.mcpReq.signal })
      },
    )
    server.registerTool('fellow_migrate', { title: 'Migrate', description: 'Apply pending migrations (apply=true) or show the plan. Destructive migrations are refused: they need human approval.', inputSchema: z.object({ apply: z.boolean().default(false) }), annotations: writesFiles, ...tool }, ({ apply }, ctx) =>
      run('fellow_migrate', ['migrate', ...(apply ? [] : ['--dry-run'])], { signal: ctx.mcpReq.signal }),
    )
    server.registerTool('fellow_fix', { title: 'Assisted fixes', description: 'Mechanical fixes for diagnostics, and the imports that are missing. With `rename`, renames what a file declares in every file that uses it instead, and writes nothing if a type breaks. Without apply=true only shows the plan.', inputSchema: z.object({ rename: z.object({ file: inProject, name: z.string().regex(/^[\p{ID_Start}$_][\p{ID_Continue}$]*$/u), to: z.string().regex(/^[\p{ID_Start}$_][\p{ID_Continue}$]*$/u) }).optional(), apply: z.boolean().default(false) }), annotations: writesFiles, ...tool }, ({ rename, apply }, ctx) =>
      run('fellow_fix', [rename ? 'rename' : 'fix', ...(apply ? [] : ['--dry-run'])], { ...(rename && { text: [rename.file, rename.name, rename.to] }), signal: ctx.mcpReq.signal }),
    )
    server.registerTool(
      'fellow_task_new',
      {
        title: 'Start a task',
        description: 'Record a baseline and create a plan skeleton with relevant context for a business request. For a small change, pass tests (what proves it) and modules, newModules (the ones it creates) and/or files (where it stays): the plan is then complete and the next step is fellow_task_evidence.',
        inputSchema: z.object({
          request: z.string().min(3),
          tests: z.array(z.string().min(1)).optional(),
          modules: z.array(z.string().min(1)).optional(),
          newModules: z.array(z.string().min(1)).optional(),
          files: z.array(z.string().min(1)).optional(),
        }),
        annotations: writesFiles,
        ...tool,
      },
      ({ request, tests, modules, newModules, files }, ctx) =>
        // `--opt=value`: a value that starts with "-" stays a value.
        run(
          'fellow_task_new',
          [
            'task:new',
            ...(tests ?? []).map((test) => `--test=${test}`),
            ...(modules ?? []).map((module) => `--module=${module}`),
            ...(newModules ?? []).map((module) => `--new-module=${module}`),
            ...(files ?? []).map((file) => `--file=${file}`),
          ],
          { text: [request], signal: ctx.mcpReq.signal },
        ),
    )
    server.registerTool('fellow_task_check', { title: 'Validate a plan', description: 'Validate the task plan: completeness, traceability, consistency with the project, predicted approvals.', inputSchema: z.object({ id: z.string() }), annotations: readOnly, ...tool }, ({ id }, ctx) =>
      run('fellow_task_check', ['task:check'], { text: [id], signal: ctx.mcpReq.signal }),
    )
    server.registerTool(
      'fellow_task_evidence',
      { title: 'Evidence Report', description: 'Build the Evidence Report of a task: diff, contracts, migrations, checks, tests, acceptance, risks, approvals.', inputSchema: z.object({ id: z.string(), tests: z.boolean().default(true) }), annotations: writesFiles, ...tool },
      ({ id, tests }, ctx) => run('fellow_task_evidence', ['task:evidence', ...(tests ? [] : ['--no-tests'])], { text: [id], signal: ctx.mcpReq.signal }),
    )

    server.registerTool('fellow_errors', { title: 'Error groups', description: 'Unexpected errors grouped by fingerprint, with counts, route, origin and last request id.', inputSchema: z.object({ hours: z.number().int().positive().default(168) }), annotations: readOnly, ...tool }, ({ hours }, ctx) =>
      run('fellow_errors', ['errors', '--hours', String(hours)], { signal: ctx.mcpReq.signal }),
    )
    server.registerTool('fellow_diagnose', { title: 'Diagnose a failure', description: 'Explain a request id, error fingerprint, job id or workflow id: findings, origin, related code, likely causes, next steps.', inputSchema: z.object({ id: z.string().min(1) }), annotations: readOnly, ...tool }, ({ id }, ctx) =>
      run('fellow_diagnose', ['diagnose'], { text: [id], signal: ctx.mcpReq.signal }),
    )
    server.registerTool('fellow_queue_status', { title: 'Queues and workers', description: 'Job queue depth (pending, ready, running, dead) and live workers.', inputSchema: z.object({}), annotations: readOnly, ...tool }, (_args, ctx) =>
      run('fellow_queue_status', ['queue:status'], { signal: ctx.mcpReq.signal }),
    )
    server.registerTool(
      'fellow_dev_status',
      {
        title: 'Live dev server status',
        description: 'Inspect the running `fellow dev` server: URL, HMR/rebuild counts and recent bundling, server or browser errors.',
        inputSchema: z.object({ errorsOnly: z.boolean().default(false), limit: z.number().int().min(1).max(200).optional() }),
        annotations: readOnly,
        ...tool,
      },
      ({ errorsOnly, limit }, ctx) =>
        run('fellow_dev_status', ['dev:status', ...(errorsOnly ? ['--errors'] : []), ...(limit ? ['--limit', String(limit)] : [])], { signal: ctx.mcpReq.signal }),
    )
    server.registerTool(
      'fellow_schema',
      {
        title: 'PostgreSQL schema & RLS',
        description: 'Read-only PostgreSQL 19 catalog introspection: tables, columns, indexes, foreign keys and row-level security policies (metadata only, never application rows).',
        inputSchema: z.object({ table: z.string().regex(/^[a-zA-Z_][a-zA-Z0-9_]*$/).optional() }),
        annotations: readOnly,
        ...tool,
      },
      ({ table }, ctx) => run('fellow_schema', ['schema', ...(table ? ['--table', table] : [])], { signal: ctx.mcpReq.signal }),
    )
    server.registerTool(
      'fellow_simulate',
      {
        title: 'Simulate change (sandbox)',
        description: 'Validate proposed file changes in an isolated overlay without touching disk: Architecture Validator (FW-*), approvals (including app.ts key diffing), optional type check, and affected tests.',
        inputSchema: z.object({
          files: z.array(z.object({ path: z.string().min(1), content: z.string() })).min(1).max(20),
          noTypes: z.boolean().default(false),
        }),
        annotations: readOnly,
        ...tool,
      },
      async ({ files, noTypes }, ctx) => {
        const { mkdtempSync, rmSync, writeFileSync } = await import('node:fs')
        const { tmpdir } = await import('node:os')
        const dir = mkdtempSync(join(tmpdir(), 'fellow-mcp-sim-'))
        const patchFile = join(dir, 'patch.json')
        try {
          writeFileSync(patchFile, JSON.stringify({ files }))
          return await run('fellow_simulate', ['simulate', '--patch', patchFile, ...(noTypes ? ['--no-types'] : [])], { signal: ctx.mcpReq.signal })
        } finally {
          rmSync(dir, { recursive: true, force: true })
        }
      },
    )
    server.registerTool(
      'fellow_db_explain',
      {
        title: 'Read-only EXPLAIN & RLS check',
        description: 'Run a strictly read-only EXPLAIN (FORMAT JSON) inside a rolled-back READ ONLY transaction with a query.cancel() timeout, warning about sequential scans and non-LEAKPROOF functions under FORCE ROW LEVEL SECURITY.',
        inputSchema: z.object({
          query: z.string().min(6),
          tenant: z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i).optional(),
        }),
        annotations: readOnly,
        ...tool,
      },
      ({ query, tenant }, ctx) =>
        run('fellow_db_explain', ['db:explain', ...(tenant ? ['--tenant', tenant] : [])], { text: [query], signal: ctx.mcpReq.signal }),
    )
    server.registerTool(
      'fellow_db_query',
      {
        title: 'Read-only SQL query (local dev)',
        description: 'Run a strictly read-only SELECT/WITH/TABLE query locally (disabled in production) inside a rolled-back READ ONLY transaction with forced LIMIT (max 200), typed-array normalization (Int32Array/Float32Array -> Array), and automatic sensitive-column redaction.',
        inputSchema: z.object({
          query: z.string().min(6),
          tenant: z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i).optional(),
          limit: z.number().int().min(1).max(200).default(50),
        }),
        annotations: readOnly,
        ...tool,
      },
      ({ query, tenant, limit }, ctx) =>
        run('fellow_db_query', ['db:query', '--limit', String(limit), ...(tenant ? ['--tenant', tenant] : [])], { text: [query], signal: ctx.mcpReq.signal }),
    )
    server.registerTool(
      'fellow_agent_check',
      {
        title: 'Agent layer check',
        description: 'Validate the layered .agents/ configuration (rules frontmatter, skills, custom subagent tool allowlist, hooks.json schema, context budgets, and docs drift).',
        inputSchema: z.object({ strict: z.boolean().default(false) }),
        annotations: readOnly,
        ...tool,
      },
      ({ strict }, ctx) => run('fellow_agent_check', ['agent:check', ...(strict ? ['--strict'] : [])], { signal: ctx.mcpReq.signal }),
    )

    for (const skill of listSkills()) {
      server.registerPrompt(skill.name, { title: skill.name, description: skill.description }, () => ({ messages: [{ role: 'user', content: { type: 'text', text: readSkill(skill.name)!.body } }] }))
    }

    return server
  }

  serveStdio(createServer)
  // Keep running until the client closes stdin, then stop whatever is still running.
  await new Promise<void>((resolve) => process.stdin.on('close', resolve))
  for (const child of running) stop(child)
  await types?.then((service) => service.close()).catch(() => undefined)
}

/** Every tool returns the CLI's JSON result; its other fields depend on the command. */
const RESULT = z.looseObject({ ok: z.boolean(), command: z.string(), exitCode: z.number().int() })

function parseJson(text: string): Record<string, unknown> | null {
  if (!text.startsWith('{')) return null
  try {
    const value = JSON.parse(text)
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null
  } catch {
    return null
  }
}

/** Replaces a result over the limit with valid JSON: outcome, diagnostics, a preview and how to ask for less. */
export function truncate(body: string, command: string, tool: string, maxChars: number): string {
  const result = JSON.parse(body) as { ok?: boolean; exitCode?: number; diagnostics?: unknown[] }
  const envelope = {
    ok: result.ok ?? false,
    command,
    exitCode: result.exitCode ?? 1,
    truncated: true,
    chars: body.length,
    limit: maxChars,
    hint: `The result was longer than ${maxChars} characters. ${NARROW[tool] ?? 'Narrow the call.'} The limit is FELLOW_MCP_MAX_CHARS.`,
    diagnostics: (result.diagnostics ?? []).slice(0, 20),
    preview: '',
  }
  // Escaping can make the preview longer than its source, so shrink it until the envelope fits.
  let room = Math.max(0, maxChars - JSON.stringify(envelope).length)
  for (;;) {
    envelope.preview = body.slice(0, room)
    const text = JSON.stringify(envelope)
    if (text.length <= maxChars || room === 0) return text
    room = Math.floor(room * 0.9)
  }
}
