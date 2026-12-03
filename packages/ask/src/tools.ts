import type { Ask } from './ask'

// WebMCP: the page offers its search to the agent in the browser. https://webmachinelearning.github.io/webmcp/
interface ModelContext {
  registerTool(tool: unknown): unknown
}

export interface SearchToolOptions {
  /** Tool name. Default: `search_knowledge`. */
  name?: string
  title?: string
  description?: string
  /** Called each time an agent uses the tool, e.g. to tell the person on the page. */
  onUse?: (query: string) => void
  /** Where the full text is, mentioned in the tool's answers. */
  source?: string
}

/** Registers a read-only search tool for browser agents. Returns false where WebMCP does not exist. */
export async function registerSearchTool(ask: Ask, options: SearchToolOptions = {}): Promise<boolean> {
  const context = (document as { modelContext?: ModelContext }).modelContext ?? (navigator as { modelContext?: ModelContext }).modelContext
  if (!context || typeof context.registerTool !== 'function') return false
  const where = options.source ? ` The full text is at ${options.source}.` : ''
  try {
    await context.registerTool({
      name: options.name ?? 'search_knowledge',
      title: options.title ?? 'Search the knowledge of this application',
      description: options.description ?? `Searches what this application documents about itself and returns the most relevant sections as Markdown.${where}`,
      inputSchema: {
        type: 'object',
        properties: { query: { type: 'string', description: 'What to look for, in plain words.' }, limit: { type: 'integer', minimum: 1, maximum: 8, description: 'How many sections to return. Default 3.' } },
        required: ['query'],
      },
      annotations: { readOnlyHint: true },
      async execute({ query, limit }: { query: string; limit?: number } = { query: '' }) {
        const hits = await ask.search(String(query), Math.min(8, Math.max(1, Number(limit) || 3)))
        const text = hits.length ? hits.map((hit) => `## ${hit.title}\n\n${hit.body}`).join('\n\n---\n\n') : `No section matches "${query}".${where}`
        options.onUse?.(String(query))
        return text
      },
    })
    return true
  } catch (cause) {
    console.warn('[fellow-ask] WebMCP', cause)
    return false
  }
}
