// An MCP endpoint (Streamable HTTP) for any fetch-style runtime: Cloudflare Workers, Bun, Deno. It serves the
// same `AgentTool`s a page registers through WebMCP, on the official MCP TypeScript SDK v2. Stateless: nothing is
// kept between requests, so it runs on serverless platforms as is.
import { McpServer, createMcpHandler, fromJsonSchema, type JsonSchemaType } from '@modelcontextprotocol/server'
import type { AgentTool } from './tools'

export interface McpEndpointOptions {
  /** Server name sent to clients, e.g. `my-app-docs`. */
  name: string
  title?: string
  /** Server version; may be loaded (for example from a file published with the site). */
  version: string | (() => string | Promise<string>)
  /** Told to the agent when it connects: what the server is for and which tool to start with. */
  instructions?: string
  tools: AgentTool<any>[]
  /** Allowed browser origins (CORS). Default `*`: a read-only public endpoint. `false` sends no CORS headers. */
  origin?: string | false
}

export interface McpEndpoint {
  fetch(request: Request): Promise<Response>
}

const CORS_METHODS = 'POST, OPTIONS'
const CORS_HEADERS = 'content-type, accept, authorization, mcp-protocol-version, mcp-session-id, last-event-id'

/**
 * Creates the endpoint. Mount it on one path (`/mcp`) and put a rate limit in front of it where the platform has
 * one: the endpoint itself does no authentication and keeps no state.
 */
export function createMcpEndpoint(options: McpEndpointOptions): McpEndpoint {
  const version = typeof options.version === 'function' ? options.version : () => options.version as string
  const handler = createMcpHandler(
    async () => {
      const server = new McpServer({ name: options.name, title: options.title, version: await version() }, { instructions: options.instructions })
      for (const tool of options.tools) {
        server.registerTool(
          tool.name,
          { title: tool.title, description: tool.description, inputSchema: fromJsonSchema<Record<string, unknown>>(tool.inputSchema as JsonSchemaType), annotations: tool.annotations },
          async (args: Record<string, unknown>) => {
            const result = await tool.run(args)
            const text = typeof result === 'string' ? result : JSON.stringify(result, null, 2)
            const structured = result !== null && typeof result === 'object' && !Array.isArray(result)
            return { content: [{ type: 'text' as const, text }], ...(structured ? { structuredContent: result as Record<string, unknown> } : {}) }
          },
        )
      }
      return server
    },
    { responseMode: 'json' },
  )

  const cors = (headers: Headers) => {
    if (options.origin === false) return headers
    headers.set('access-control-allow-origin', options.origin ?? '*')
    headers.set('access-control-allow-methods', CORS_METHODS)
    headers.set('access-control-allow-headers', CORS_HEADERS)
    headers.set('access-control-expose-headers', 'mcp-session-id, mcp-protocol-version')
    return headers
  }

  return {
    async fetch(request) {
      if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors(new Headers()) })
      let response: Response
      try {
        response = await handler.fetch(request)
      } catch {
        response = Response.json({ jsonrpc: '2.0', id: null, error: { code: -32603, message: 'Internal error.' } }, { status: 500 })
      }
      return new Response(response.body, { status: response.status, statusText: response.statusText, headers: cors(new Headers(response.headers)) })
    },
  }
}
