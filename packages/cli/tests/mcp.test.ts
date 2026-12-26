import { afterAll, beforeAll, expect, test } from 'bun:test'
import { Client } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FELLOW_MANIFEST } from '@fellowframework/core'
import { APPROVAL_ACTIONS } from '../src/agent/approvals'
import { redact, truncate } from '../src/agent/mcp'
import { EXIT } from '../src/runtime'
import { TEMPLATES } from '../src/scaffold'

const root = join(import.meta.dir, '../../../examples/records')
const bin = join(import.meta.dir, '../src/bin.ts')
let client: Client

beforeAll(async () => {
  client = new Client({ name: 'fellow-test', version: '1.0.0' })
  await client.connect(new StdioClientTransport({ command: 'bun', args: [bin, 'mcp', '--cwd', root], env: { ...(process.env as Record<string, string>), FELLOW_NO_LOG: '' } }))
})
afterAll(() => client.close())

type ToolResult = { content: { text: string }[]; structuredContent?: unknown; isError?: boolean }
/** The text and the structured result must be the same object, in every outcome. */
const bodyOf = (result: ToolResult) => {
  const body = JSON.parse(result.content[0]!.text)
  expect(result.structuredContent).toEqual(body)
  return body
}
const call = async (name: string, args: Record<string, unknown> = {}, on = client) => {
  const result = (await on.callTool({ name, arguments: args })) as ToolResult
  return { isError: !!result.isError, body: bodyOf(result), text: result.content[0]!.text }
}

test('exposes scoped tools and the skills as prompts, and nothing that needs a human', async () => {
  const { tools } = await client.listTools()
  const names = tools.map((tool) => tool.name)
  expect(names).toEqual(FELLOW_MANIFEST.mcp.tools)
  expect(names.some((name) => /restore|backup/.test(name))).toBe(false)
  expect(names.some((name) => /approve|token/.test(name))).toBe(false)
  const { prompts } = await client.listPrompts()
  expect(prompts.map((prompt) => prompt.name)).toContain('fellow-architect')
  expect(prompts.map((prompt) => prompt.name)).toContain('fellow-feature')
})

test('FELLOW_MANIFEST matches the CLI exit codes, templates, approval actions and pinned Nitro', () => {
  expect(FELLOW_MANIFEST.exitCodes.map((entry) => entry.code)).toEqual(Object.values(EXIT))
  expect(FELLOW_MANIFEST.templates.map((entry): string => entry.name)).toEqual(Object.keys(TEMPLATES))
  expect(FELLOW_MANIFEST.approvals.actions).toEqual(Object.keys(APPROVAL_ACTIONS))
  const scaffold = readFileSync(join(import.meta.dir, '../src/scaffold.ts'), 'utf8')
  expect(scaffold).toContain(`nitro: '${FELLOW_MANIFEST.requirements.nitro}'`)
})

test('tools return compact CLI JSON results and are logged', async () => {
  const context = await call('fellow_context', { query: 'documento' })
  expect(context.isError).toBe(false)
  expect(context.body.data.results.length).toBeGreaterThan(0)
  expect(context.text).not.toContain('\n  ')
  const log = join(root, '.fellow/logs/mcp.jsonl')
  expect(existsSync(log)).toBe(true)
  expect(readFileSync(log, 'utf8')).toContain('"tool":"fellow_context"')
})

test('a call that is refused before a command runs is logged with the reason, and without what it brought', async () => {
  const file = join(root, '.fellow/logs/mcp.jsonl')
  const lines = () => (existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as { tool: string; args: string[]; exitCode: number; refused?: string }) : [])
  const send = (name: string, args: Record<string, unknown>) => client.callTool({ name, arguments: args }).then((answer) => (answer as { isError?: boolean }).isError === true, () => true)
  const planted = 'postgres://owner:pl4nted@db.example.org/app'
  const first = lines().length
  const { tools } = await client.listTools()
  expect(tools).toHaveLength(24)
  const withArguments = tools.filter((tool) => Object.keys(tool.inputSchema.properties ?? {}).length > 0)
  for (const tool of withArguments) {
    const before = lines().length
    const wrong = Object.fromEntries(Object.keys(tool.inputSchema.properties!).map((name) => [name, { [planted]: planted }]))
    expect([tool.name, await send(tool.name, wrong)]).toEqual([tool.name, true])
    const [line, ...others] = lines().slice(before)
    expect([others.length, line]).toEqual([0, expect.objectContaining({ tool: tool.name, args: [], exitCode: 2, refused: expect.stringContaining('Invalid arguments') })])
  }
  const before = lines().length
  expect(await send('fellow_generate', { generator: 'make:module', args: ['probe'], options: { force: true, [planted]: planted } })).toBe(true)
  expect(await send('fellow_approve', { id: planted })).toBe(true)
  expect(await send('fellow_types', { action: 'inspect' })).toBe(true)
  // What is long is cut, and never in the middle of a password: without the `@`, nothing would tell that it is one.
  for (let length = 60; length < 100; length += 3) expect(await send(`${'x'.repeat(length)}.${planted}`, {})).toBe(true)
  for (let length = 440; length < 480; length += 3) expect(await send('fellow_generate', { generator: 'make:module', args: ['probe'], options: { [`${'o'.repeat(length)}.${planted}`]: 'x' } })).toBe(true)
  expect(lines().slice(before, before + 3)).toEqual([
    expect.objectContaining({ tool: 'fellow_generate', exitCode: 2, refused: 'Option --force is not allowed here.' }),
    expect.objectContaining({ tool: 'fellow_approve', exitCode: 2, refused: expect.stringContaining('not found') }),
    expect.objectContaining({ tool: 'fellow_types', args: ['inspect'], exitCode: 2, refused: 'action=inspect needs `file`.' }),
  ])
  expect(JSON.stringify(lines().slice(first))).not.toContain('pl4nted')
}, 30_000)

test('generators only plan unless apply is set, and forced overwrites are refused', async () => {
  const plan = await call('fellow_generate', { generator: 'make:module', args: ['mcpprobe'] })
  expect(plan.body.data).toMatchObject({ applied: false, dryRun: true })
  expect(existsSync(join(root, 'modules/mcpprobe'))).toBe(false)
  const forced = (await client.callTool({ name: 'fellow_generate', arguments: { generator: 'make:module', args: ['mcpprobe'], options: { force: true } } })) as { isError?: boolean; content: { text: string }[] }
  expect(forced.isError).toBe(true)
  expect(forced.content[0]!.text).toContain('not allowed')
})

test('free text is never read as an option, and the map can be asked one module at a time', async () => {
  const context = await call('fellow_context', { query: '--cwd=/tmp -x --json documento' })
  expect(context.isError).toBe(false)
  expect(context.body.data.query).toBe('--cwd=/tmp -x --json documento')
  const intel = await call('fellow_intel', { module: 'records' })
  expect(intel.body.data.modules.map((module: { id: string }) => module.id)).toEqual(['records'])
  const unknown = await call('fellow_intel', { module: 'nope' })
  expect(unknown.isError).toBe(true)
  expect(unknown.body.exitCode).toBe(2)

  // Stack Advisor works both for brand-new interviews (fresh: true) and evolving the current project.
  const freshStack = await call('fellow_plan_stack', { fresh: true })
  expect(freshStack.isError).toBe(false)
  expect(freshStack.body.data.status).toBe('needs-input')
  expect(freshStack.body.data.nextQuestions[0].id).toBe('kind')

  const evolvedStack = await call('fellow_plan_stack', { answers: { storage: 's3', cache: 'redis' } })
  expect(evolvedStack.isError).toBe(false)
  expect(evolvedStack.body.data.status).toBe('ready')
  expect(evolvedStack.body.data.diff.envToAdd.map((e: { name: string }) => e.name)).toEqual(
    expect.arrayContaining(['FELLOW_CACHE', 'REDIS_URL', 'FELLOW_STORAGE', 'S3_BUCKET']),
  )

  const devStatus = await call('fellow_dev_status', {})
  expect(devStatus.isError).toBe(false)
  expect(devStatus.body.command).toBe('dev:status')
  expect(typeof devStatus.body.data.running).toBe('boolean')
}, 20_000)

/** A second server with small limits, to exercise truncation and timeouts quickly. */
async function limitedClient(env: Record<string, string>) {
  const limited = new Client({ name: 'fellow-test-limits', version: '1.0.0' })
  await limited.connect(new StdioClientTransport({ command: 'bun', args: [bin, 'mcp', '--cwd', root], env: { ...(process.env as Record<string, string>), FELLOW_NO_LOG: '', ...env } }))
  return limited
}

test('a result over the limit becomes valid JSON with a preview and how to narrow the call', async () => {
  const limited = await limitedClient({ FELLOW_MCP_MAX_CHARS: '3000' })
  try {
    const { body, text } = await call('fellow_intel', {}, limited)
    expect(text.length).toBeLessThanOrEqual(3000)
    expect(body).toMatchObject({ truncated: true, command: 'intel', limit: 3000 })
    expect(body.chars).toBeGreaterThan(3000)
    expect(body.hint).toContain('module')
    expect(body.preview.length).toBeGreaterThan(0)
  } finally {
    await limited.close()
  }
}, 20_000)

test('a call past the timeout is stopped and reported, also for a tool without parameters', async () => {
  const limited = await limitedClient({ FELLOW_MCP_TIMEOUT_MS: '20' })
  try {
    // fellow_doctor has no parameters: its handler still receives the request context.
    const { body, isError } = await call('fellow_doctor', {}, limited)
    expect(isError).toBe(true)
    expect(body).toMatchObject({ ok: false, command: 'doctor', exitCode: 3 })
    expect(body.diagnostics[0].id).toBe('FW-MCP-001')
  } finally {
    await limited.close()
  }
})

test('a CLI that fails before its JSON result returns what it printed, without credentials', async () => {
  // A preload that makes only the tool's subprocess (FELLOW_INVOKER=mcp) crash, not the server.
  const preload = join(mkdtempSync(join(tmpdir(), 'fellow-mcp-')), 'crash.ts')
  writeFileSync(preload, "if (process.env.FELLOW_INVOKER === 'mcp') { console.log('cannot reach postgres://app:s3cret@db/app'); console.error('fatal: boom'); process.exit(70) }\n")
  const limited = await limitedClient({ BUN_OPTIONS: `--preload ${preload}` })
  try {
    const { body, isError, text } = await call('fellow_doctor', {}, limited)
    expect(isError).toBe(true)
    expect(body).toMatchObject({ ok: false, command: 'doctor', exitCode: 70, output: 'cannot reach postgres://***@db/app', stderr: 'fatal: boom' })
    expect(text).not.toContain('s3cret')
  } finally {
    await limited.close()
  }
})

test('every tool declares the shape of its structured result', async () => {
  const { tools } = await client.listTools()
  for (const tool of tools) expect({ name: tool.name, required: tool.outputSchema?.required }).toEqual({ name: tool.name, required: ['ok', 'command', 'exitCode'] })
})

// `fellow test` only starts `bun test` when the example application can reach its database.
test.skipIf(!process.env.DATABASE_URL)('a cancelled call stops its whole process tree', async () => {
  const grandchildren = () =>
    Bun.spawnSync(['ps', '-eo', 'args']).stdout.toString().split('\n').filter((line) => /^\S*bun test --reporter=junit .*documents\.test\.ts/.test(line.trim()))
  const controller = new AbortController()
  // fellow_test starts `bun test` as a grandchild: cancel once it runs, then it must be gone.
  const pending = client.callTool({ name: 'fellow_test', arguments: { files: ['modules/records/tests/documents.test.ts'] } }, { signal: controller.signal }).catch((error: Error) => error)
  const deadline = Date.now() + 10_000
  while (grandchildren().length === 0 && Date.now() < deadline) await Bun.sleep(25)
  expect(grandchildren().length).toBeGreaterThan(0)
  controller.abort()
  expect(await pending).toBeInstanceOf(Error)
  const gone = Date.now() + 5_000
  while (grandchildren().length > 0 && Date.now() < gone) await Bun.sleep(50)
  expect(grandchildren()).toEqual([])
}, 20_000)

test('fellow_types keeps the compiler open: checks, tries an unwritten edit and inspects', async () => {
  const service = 'modules/records/services/routing.ts'
  const first = await call('fellow_types')
  expect(first.body).toMatchObject({ ok: true, command: 'types', exitCode: 0, diagnostics: [] })
  const again = await call('fellow_types', { files: [service] })
  expect(again.body.data.warm).toBe(true)

  const before = readFileSync(join(root, service), 'utf8')
  const tried = await call('fellow_types', { proposed: [{ file: service, text: before.replace('Promise<{ from: string }>', 'Promise<{ from: number }>') }] })
  expect(tried.isError).toBe(true)
  expect(tried.body.exitCode).toBe(1)
  expect(tried.body.diagnostics.some((d: { file: string }) => d.file !== service)).toBe(true)
  expect(readFileSync(join(root, service), 'utf8')).toBe(before)

  const inspected = await call('fellow_types', { action: 'inspect', file: 'modules/records/routes/documents.create.ts' })
  expect(inspected.body.data.symbols[0]).toMatchObject({ kind: 'route', shapes: { body: expect.stringContaining('title: string') } })
  expect((await call('fellow_types', { action: 'inspect' })).body).toMatchObject({ ok: false, exitCode: 2 })
  // A path that leaves the project is refused before anything runs.
  const outside = (await client.callTool({ name: 'fellow_types', arguments: { action: 'inspect', file: '../../package.json' } }).catch((error: Error) => ({ isError: true, error }))) as { isError?: boolean }
  expect(outside.isError).toBe(true)
  const log = readFileSync(join(root, '.fellow/logs/mcp.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line))
  expect(log.some((entry) => entry.tool === 'fellow_types' && entry.args.includes(`proposed:${service}`))).toBe(true)
}, 60_000)

test('fellow_fix renames a declaration, with the plan first and nothing outside the project', async () => {
  const service = 'modules/records/services/documents.ts'
  const { data } = await call('fellow_types', { action: 'inspect', file: service }).then(({ body }) => body as { data: Record<string, unknown> })
  const name = /export async function (\w+)/.exec(readFileSync(join(root, service), 'utf8'))![1]!
  expect(JSON.stringify(data)).toContain(name)
  const before = readFileSync(join(root, service), 'utf8')
  const planned = await call('fellow_fix', { rename: { file: service, name, to: 'renamedByAgent' } })
  expect((planned.body.data as { files: { file: string }[] }).files.map(({ file }) => file)).toContain(service)
  expect(readFileSync(join(root, service), 'utf8')).toBe(before)
  for (const rename of [{ file: '../outside.ts', name, to: 'x' }, { file: service, name, to: '--force' }]) {
    expect(await client.callTool({ name: 'fellow_fix', arguments: { rename } }).then((answer) => (answer as { isError?: boolean }).isError === true, () => true)).toBe(true)
  }
}, 60_000)

test('credentials in URLs are masked, and truncation keeps valid JSON within the limit', () => {
  expect(redact('connect postgres://fellow:s3cret@127.0.0.1:5432/app failed; redis://:pw@cache:6379')).toBe('connect postgres://***@127.0.0.1:5432/app failed; redis://***@cache:6379')
  expect(redact('https://fellow.run/docs')).toBe('https://fellow.run/docs')
  const long = JSON.stringify({ ok: true, exitCode: 0, data: { text: '"quoted"\n'.repeat(5000) }, diagnostics: [] })
  const cut = truncate(long, 'intel', 'fellow_intel', 2000)
  expect(cut.length).toBeLessThanOrEqual(2000)
  expect(JSON.parse(cut)).toMatchObject({ ok: true, truncated: true, command: 'intel', limit: 2000 })
})

// Every tool must answer with the CLI's JSON result: an extra line on stdout would turn it into a false failure.
test.skipIf(!process.env.DATABASE_URL)('every tool returns the CLI JSON result, never a raw-output fallback', async () => {
  const calls: [string, Record<string, unknown>][] = [
    ['fellow_intel', {}], ['fellow_plan_stack', {}], ['fellow_context', { query: 'document', pack: true, budget: 2000 }], ['fellow_docs', { topic: 'routes' }], ['fellow_knowledge', {}],
    ['fellow_doctor', {}], ['fellow_check', {}], ['fellow_types', {}], ['fellow_test', { files: ['modules/records/tests/documents.test.ts'] }], ['fellow_generate', { generator: 'make:module', args: ['probex'] }],
    ['fellow_migrate', {}], ['fellow_test', { files: ['modules/records/tests/documents.test.ts'], aot: true }], ['fellow_fix', {}], ['fellow_errors', { hours: 24 }], ['fellow_diagnose', { id: '00000000-0000-4000-8000-000000000000' }], ['fellow_queue_status', {}],
    ['fellow_dev_status', {}], ['fellow_schema', {}],
    ['fellow_task_check', { id: 'no-such-task' }], ['fellow_task_evidence', { id: 'no-such-task', tests: false }],
  ]
  for (const [name, args] of calls) {
    const { body } = await call(name, args)
    expect({ name, command: typeof body.command, output: 'output' in body, stderr: 'stderr' in body }).toEqual({ name, command: 'string', output: false, stderr: false })
  }
}, 120_000)
