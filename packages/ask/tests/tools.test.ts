import { afterEach, expect, test } from 'bun:test'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { createIndex, defineTool, registerSearchTool, registerTools, searchTool, type AgentTool } from '../src/index'
import { createMcpEndpoint } from '../src/mcp'

const index = createIndex('# Shop\n\n## Refunds\n\nMoney goes back to the card within five days.\n\n## Shipping\n\nOrders leave the warehouse the next morning.\n')

const status = defineTool({
  name: 'shop_status',
  title: 'Shop status',
  description: 'Returns the status of the shop.',
  inputSchema: { type: 'object', properties: {} },
  annotations: { readOnlyHint: true },
  run: () => ({ open: true, version: '1.2.3' }),
})
const explain = defineTool<{ code: number }>({
  name: 'shop_explain',
  description: 'Explains a code.',
  inputSchema: { type: 'object', properties: { code: { type: 'integer', minimum: 0, maximum: 9 } }, required: ['code'] },
  run: ({ code }) => {
    if (code === 7) throw new Error('Code 7 is reserved.')
    return `Code ${code} means nothing yet.`
  },
})
const tools: AgentTool<any>[] = [searchTool(index, { name: 'shop_search', maxLimit: 5 }), status, explain]

afterEach(() => {
  delete (globalThis as { document?: unknown }).document
  delete (globalThis as { navigator?: unknown }).navigator
})

test('without WebMCP nothing is registered, and nothing fails', async () => {
  expect(await registerTools(tools)).toEqual([])
  expect(await registerSearchTool(index)).toBe(false)
})

test('registerTools offers every tool to the browser agent, as text, and reports each use', async () => {
  const offered = new Map<string, { execute(args: unknown): Promise<string>; inputSchema: unknown }>()
  ;(globalThis as { document?: unknown }).document = {
    modelContext: {
      registerTool(tool: { name: string; execute(args: unknown): Promise<string>; inputSchema: unknown }) {
        if (tool.name === 'shop_explain') throw new Error('refused')
        offered.set(tool.name, tool)
      },
    },
  }
  const used: string[] = []
  const warn = console.warn
  console.warn = () => {}
  try {
    expect(await registerTools(tools, { onUse: (name) => used.push(name) })).toEqual(['shop_search', 'shop_status'])
  } finally {
    console.warn = warn
  }
  const rawStatus = await offered.get('shop_status')!.execute({})
  expect(rawStatus).toBe('{"open":true,"version":"1.2.3"}')
  expect(JSON.parse(rawStatus)).toEqual({ open: true, version: '1.2.3' })
  expect(await offered.get('shop_search')!.execute({ query: 'refunds card' })).toContain('## Refunds')
  expect(offered.get('shop_search')!.inputSchema).toMatchObject({ required: ['query'], properties: { limit: { maximum: 5 } } })
  expect(used).toEqual(['shop_status', 'shop_search'])
})

const endpoint = createMcpEndpoint({ name: 'shop-docs', title: 'Shop docs', version: async () => '1.2.3', instructions: 'Search the shop docs.', tools })
const url = 'https://shop.example/mcp'
const post = (body: unknown, headers: Record<string, string> = {}) =>
  endpoint.fetch(new Request(url, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers }, body: JSON.stringify(body) }))

test('the MCP endpoint serves the same tools to the official client, with structured results and validation', async () => {
  const client = new Client({ name: 'test', version: '1' })
  await client.connect(new StreamableHTTPClientTransport(new URL(url), { fetch: (input, init) => endpoint.fetch(new Request(input, init)) }))
  try {
    expect(client.getServerVersion()).toMatchObject({ name: 'shop-docs', version: '1.2.3' })
    expect(client.getInstructions()).toBe('Search the shop docs.')
    const { tools: listed } = await client.listTools()
    expect(listed.map((tool) => tool.name)).toEqual(['shop_search', 'shop_status', 'shop_explain'])
    expect(listed[1]!.annotations).toMatchObject({ readOnlyHint: true })

    const found = (await client.callTool({ name: 'shop_search', arguments: { query: 'shipping warehouse', limit: 1 } })) as { content: { text: string }[] }
    expect(found.content[0]!.text).toStartWith('## Shipping')
    const linkedTool = searchTool(
      createIndex('# Docs\n\n## Agents\n\nSource: https://fellow.run/docs/agents\nOverview.\n\n## Agents — Human approval\n\nNeeds a human.\n'),
      { name: 'docs_search' },
    )
    const linkedOut = String(await linkedTool.run({ query: 'human approval', limit: 1 }))
    expect(linkedOut).toContain('## Agents — Human approval')
    expect(linkedOut).toContain('Source: https://fellow.run/docs/agents#human-approval')
    const state = await client.callTool({ name: 'shop_status', arguments: {} })
    expect(state.structuredContent).toEqual({ open: true, version: '1.2.3' })
    const stateText = (state.content as { text: string }[])[0]!.text
    expect(stateText).toBe('{"open":true,"version":"1.2.3"}')
    expect(JSON.parse(stateText)).toEqual({ open: true, version: '1.2.3' })

    const invalid = (await client.callTool({ name: 'shop_explain', arguments: { code: 12 } })) as { isError?: boolean; content: { text: string }[] }
    expect(invalid.isError).toBe(true)
    expect(invalid.content[0]!.text).toContain('Input validation error')
    const thrown = (await client.callTool({ name: 'shop_explain', arguments: { code: 7 } })) as { isError?: boolean; content: { text: string }[] }
    expect(thrown.isError).toBe(true)
    expect(thrown.content[0]!.text).toContain('Code 7 is reserved.')
  } finally {
    await client.close()
  }
})

test('the MCP endpoint answers 2025 clients, browsers (CORS) and refuses what it does not serve', async () => {
  for (const protocolVersion of ['2025-03-26', '2025-06-18', '2025-11-25']) {
    const response = await post({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion, capabilities: {}, clientInfo: { name: 'raw', version: '1' } } })
    expect(response.status).toBe(200)
    expect(response.headers.get('access-control-allow-origin')).toBe('*')
    expect(await response.text()).toContain(`"protocolVersion":"${protocolVersion}"`)
  }
  const preflight = await endpoint.fetch(new Request(url, { method: 'OPTIONS' }))
  expect(preflight.status).toBe(204)
  expect(preflight.headers.get('access-control-allow-headers')).toContain('mcp-protocol-version')
  const browser = await post({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'page', version: '1' } } }, { origin: 'https://another.example' })
  expect(browser.status).toBe(200)
  expect(browser.headers.get('access-control-allow-origin')).toBe('*')
  const get = await endpoint.fetch(new Request(url))
  expect(get.status).toBe(405)
  expect(get.headers.get('access-control-allow-origin')).toBe('*')
  expect((await post({ jsonrpc: '2.0', id: 1, method: 'ping' }, { 'content-type': 'text/plain' })).status).toBe(415)
  const closed = createMcpEndpoint({ name: 'x', version: '1', tools: [], origin: false })
  expect((await closed.fetch(new Request(url, { method: 'OPTIONS' }))).headers.get('access-control-allow-origin')).toBeNull()
})
