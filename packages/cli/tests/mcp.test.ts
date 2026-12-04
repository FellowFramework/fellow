import { afterAll, beforeAll, expect, test } from 'bun:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const root = join(import.meta.dir, '../../../examples/records')
const bin = join(import.meta.dir, '../src/bin.ts')
let client: Client

beforeAll(async () => {
  client = new Client({ name: 'fellow-test', version: '1.0.0' })
  await client.connect(new StdioClientTransport({ command: 'bun', args: [bin, 'mcp', '--cwd', root], env: { ...(process.env as Record<string, string>), FELLOW_NO_LOG: '' } }))
})
afterAll(() => client.close())

const call = async (name: string, args: Record<string, unknown> = {}) => {
  const result = (await client.callTool({ name, arguments: args })) as { content: { text: string }[]; isError?: boolean }
  return { isError: !!result.isError, body: JSON.parse(result.content[0]!.text) }
}

test('exposes scoped tools and the skills as prompts, and nothing that needs a human', async () => {
  const { tools } = await client.listTools()
  const names = tools.map((tool) => tool.name)
  expect(names).toContain('fellow_context')
  expect(names).toContain('fellow_task_evidence')
  expect(names).toEqual(expect.arrayContaining(['fellow_diagnose', 'fellow_errors', 'fellow_queue_status']))
  expect(names.some((name) => /restore|backup/.test(name))).toBe(false)
  expect(names.some((name) => /approve|token/.test(name))).toBe(false)
  const { prompts } = await client.listPrompts()
  expect(prompts.map((prompt) => prompt.name)).toContain('fellow-feature')
})

test('tools return the CLI JSON result and are logged', async () => {
  const context = await call('fellow_context', { query: 'documento' })
  expect(context.isError).toBe(false)
  expect(context.body.data.results.length).toBeGreaterThan(0)
  const log = join(root, '.fellow/logs/mcp.jsonl')
  expect(existsSync(log)).toBe(true)
  expect(readFileSync(log, 'utf8')).toContain('"tool":"fellow_context"')
})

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
})

/** A second server with small limits, to exercise truncation and timeouts quickly. */
async function limitedClient(env: Record<string, string>) {
  const limited = new Client({ name: 'fellow-test-limits', version: '1.0.0' })
  await limited.connect(new StdioClientTransport({ command: 'bun', args: [bin, 'mcp', '--cwd', root], env: { ...(process.env as Record<string, string>), FELLOW_NO_LOG: '', ...env } }))
  return limited
}

test('a result over the limit becomes valid JSON with a preview and how to narrow the call', async () => {
  const limited = await limitedClient({ FELLOW_MCP_MAX_CHARS: '3000' })
  try {
    const result = (await limited.callTool({ name: 'fellow_intel', arguments: {} })) as { content: { text: string }[] }
    const text = result.content[0]!.text
    expect(text.length).toBeLessThanOrEqual(3000)
    const body = JSON.parse(text)
    expect(body).toMatchObject({ truncated: true, command: 'intel', limit: 3000 })
    expect(body.chars).toBeGreaterThan(3000)
    expect(body.hint).toContain('module')
    expect(body.preview.length).toBeGreaterThan(0)
  } finally {
    await limited.close()
  }
})

test('a call past the timeout is stopped and reported, also for a tool without parameters', async () => {
  const limited = await limitedClient({ FELLOW_MCP_TIMEOUT_MS: '20' })
  try {
    // fellow_doctor has no parameters: its handler still receives the request context.
    const doctor = (await limited.callTool({ name: 'fellow_doctor', arguments: {} })) as { content: { text: string }[]; isError?: boolean }
    const body = JSON.parse(doctor.content[0]!.text)
    expect(doctor.isError).toBe(true)
    expect(body).toMatchObject({ ok: false, command: 'doctor', exitCode: 3 })
    expect(body.diagnostics[0].id).toBe('FW-MCP-001')
  } finally {
    await limited.close()
  }
})

// `fellow test` only starts `bun test` when the example application can reach its database.
test.skipIf(!process.env.DATABASE_URL)('a cancelled call stops its whole process tree', async () => {
  const grandchildren = () =>
    Bun.spawnSync(['ps', '-eo', 'args']).stdout.toString().split('\n').filter((line) => /^\S*bun test --reporter=junit .*documents\.test\.ts/.test(line.trim()))
  const controller = new AbortController()
  // fellow_test starts `bun test` as a grandchild: cancel once it runs, then it must be gone.
  const pending = client.callTool({ name: 'fellow_test', arguments: { files: ['modules/records/tests/documents.test.ts'] } }, undefined, { signal: controller.signal }).catch((error: Error) => error)
  const deadline = Date.now() + 10_000
  while (grandchildren().length === 0 && Date.now() < deadline) await Bun.sleep(25)
  expect(grandchildren().length).toBeGreaterThan(0)
  controller.abort()
  expect(await pending).toBeInstanceOf(Error)
  const gone = Date.now() + 5_000
  while (grandchildren().length > 0 && Date.now() < gone) await Bun.sleep(50)
  expect(grandchildren()).toEqual([])
}, 20_000)
