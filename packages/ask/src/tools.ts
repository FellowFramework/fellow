import type { Hit } from './search'

/**
 * A tool for agents, written once and offered two ways: to the agent in the browser through WebMCP
 * (`registerTools`) and to agents anywhere through an MCP endpoint (`createMcpEndpoint` from
 * `@fellowframework/ask/mcp`). Plain data and a function: no dependency, safe to ship to the browser.
 */
export interface AgentTool<Args = Record<string, any>> {
  /** Unique name, in snake case: `fellow_get_status`. */
  name: string
  title?: string
  description: string
  /** JSON Schema of the arguments, an object schema. The MCP endpoint validates calls against it. */
  inputSchema: { type: 'object'; properties: Record<string, unknown>; required?: string[]; [key: string]: unknown }
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean; idempotentHint?: boolean; openWorldHint?: boolean }
  /**
   * Text, or a JSON object: sent as compact JSON text and, over MCP, also as `structuredContent`.
   * Throw an `Error` to report a failure (an MCP error result; a rejected WebMCP call).
   */
  run(args: Args): unknown
}

/** Keeps the argument types of a tool's `run` without widening the tool. */
export const defineTool = <Args>(tool: AgentTool<Args>): AgentTool<Args> => tool

/** What a tool's result looks like as text. */
export const toolText = (result: unknown): string => (typeof result === 'string' ? result : JSON.stringify(result))

// WebMCP: the page offers tools to the agent in the browser. https://webmachinelearning.github.io/webmcp/
interface ModelContext {
  registerTool(tool: unknown): unknown
}

const modelContext = (): ModelContext | undefined => {
  if (typeof document === 'undefined') return undefined
  const context = (document as { modelContext?: ModelContext }).modelContext ?? (navigator as { modelContext?: ModelContext }).modelContext
  return context && typeof context.registerTool === 'function' ? context : undefined
}

/** True where the browser offers WebMCP (`document.modelContext`). */
export const hasWebMcp = (): boolean => modelContext() !== undefined

export interface RegisterToolsOptions {
  /** Called each time an agent uses one of the tools, e.g. to tell the person on the page. */
  onUse?: (name: string, args: Record<string, unknown>) => void
}

/**
 * Registers tools for browser agents. Returns the names that were registered: none where WebMCP does not exist,
 * and a tool the browser refuses is left out (with a warning) without stopping the others.
 */
export async function registerTools(tools: AgentTool<any>[], options: RegisterToolsOptions = {}): Promise<string[]> {
  const context = modelContext()
  if (!context) return []
  const registered: string[] = []
  for (const { run, ...tool } of tools) {
    try {
      await context.registerTool({
        ...tool,
        async execute(args: Record<string, unknown> = {}) {
          options.onUse?.(tool.name, args)
          return toolText(await run(args))
        },
      })
      registered.push(tool.name)
    } catch (cause) {
      console.warn('[fellow-ask] WebMCP', tool.name, cause)
    }
  }
  return registered
}

export interface SearchToolOptions {
  /** Tool name. Default: `search_knowledge`. */
  name?: string
  title?: string
  description?: string
  /** Where the full text is, mentioned in the tool's answers. */
  source?: string
  /** Most sections one call may ask for. Default 8. */
  maxLimit?: number
  /** Called each time an agent uses the tool (only through `registerSearchTool`). */
  onUse?: (query: string) => void
}

/** Anything that searches sections: an `Ask`, a `SectionIndex`, or a loader around one. */
export interface Searchable {
  search(query: string, limit?: number): Hit[] | Promise<Hit[]>
}

/** A read-only tool that searches the sections of a text and returns the best ones as Markdown. */
export function searchTool(index: Searchable, options: SearchToolOptions = {}): AgentTool<{ query: string; limit?: number }> {
  const max = options.maxLimit ?? 8
  const where = options.source ? ` The full text is at ${options.source}.` : ''
  return {
    name: options.name ?? 'search_knowledge',
    title: options.title ?? 'Search the knowledge of this application',
    description: options.description ?? `Searches what this application documents about itself and returns the most relevant sections as Markdown.${where}`,
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', minLength: 2, description: 'What to look for, in plain words.' },
        limit: { type: 'integer', minimum: 1, maximum: max, description: 'How many sections to return. Default 3.' },
      },
      required: ['query'],
    },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    async run({ query, limit }) {
      const text = String(query ?? '').trim()
      const hits = await index.search(text, Math.min(max, Math.max(1, Number(limit) || 3)))
      return hits.length
        ? hits.map((hit) => `## ${hit.title}\n\n${hit.url ? `Source: ${hit.url}\n\n` : ''}${hit.body}`).join('\n\n---\n\n')
        : `No section matches "${text}". Try other words.${where}`
    },
  }
}

/** Registers `searchTool(ask)` for browser agents. Returns false where WebMCP does not exist. */
export async function registerSearchTool(ask: Searchable, options: SearchToolOptions = {}): Promise<boolean> {
  const names = await registerTools([searchTool(ask, options)], { onUse: (_name, args) => options.onUse?.(String(args.query ?? '')) })
  return names.length > 0
}
