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
