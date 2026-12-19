# AI agents in your application (`@fellowframework/core/ai`)

`@fellowframework/core/ai` provides a minimal, dependency-free runtime for running AI agents *inside* a multi-tenant Fellow application with security built in from the start:

- **Provider failover:** pass an array of providers (`[primary, backup]`); transient `429`, `5xx`, timeout and network errors fall through automatically while `4xx` client errors fail fast.
- **Per-tenant token budgets:** set `quota: { limit, period }` (`'day' | 'month' | 'total'`) to enforce limits through `fellow_quotas` *before* calling any LLM provider.
- **Automatic PII/secret redaction:** prompts, tool arguments and tool outputs pass through Fellow's `redact()` (respecting `redactKeys` in `app.ts`) before hitting logs or audit rows.
- **Hash-chained audit trail:** every run (`ai.run`) and tool execution (`ai.tool`) records model, provider, token usage, latency and outcome in `fellow_audit`.
- **Permission & human-approval gates on tools:** tools declare `permission`, `requiresApproval`, or `destructive`. Missing permissions throw `403`; sensitive tools pause with `status: 'awaiting-approval'` and a SHA-256 `digest` unless explicitly approved.

## Example

```ts
import { z } from '@fellowframework/core'
import { defineAgent, defineAiTool, openaiCompatibleProvider } from '@fellowframework/core/ai'

const primary = openaiCompatibleProvider({
  name: 'openai',
  baseUrl: 'https://api.openai.com/v1',
  apiKey: process.env.OPENAI_API_KEY,
  model: 'gpt-5',
})

const backup = openaiCompatibleProvider({
  name: 'ollama',
  baseUrl: 'http://127.0.0.1:11434/v1',
  model: 'llama3.3',
})

const archiveDocument = defineAiTool({
  name: 'records.archive',
  description: 'Archive a document',
  input: z.object({ id: z.string() }),
  permission: 'records.document.archive',
  requiresApproval: true,
  async execute({ id }) {
    return { archived: id }
  },
})

export const assistant = defineAgent({
  id: 'records-assistant',
  provider: [primary, backup],
  system: 'Help staff manage records concisely.',
  tools: [archiveDocument],
  quota: { limit: 100_000, period: 'day' },
})
```

## Calling an agent

```ts
const result = await assistant.run('Archive document doc-123', {
  identity,
  tenantId: identity.tenantId,
})

if (result.status === 'awaiting-approval') {
  // Show result.pendingApproval to a human, then rerun with approvedTools: [result.pendingApproval.tool]
}
```

## FAQ

**Does `@fellowframework/core/ai` pull in vendor SDKs?**
No. `openaiCompatibleProvider` uses Bun's native `fetch` with `AbortSignal.timeout()` and works with OpenAI, OpenRouter, Gemini compatibility endpoints, Ollama, vLLM, or any OpenAI-compatible gateway. Use `createAiProvider()` to plug in any custom provider directly.

**How does it differ from Laravel AI SDK?**
Every call is wired to Fellow's existing tenant isolation, `fellow_quotas`, `redact()` / `redactKeys`, hash-chained `fellow_audit`, and permission/approval gates without extra packages or separate infrastructure.
