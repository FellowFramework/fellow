# AI agents in your application (`@fellowframework/core/ai`)

`@fellowframework/core/ai` provides a minimal, dependency-free runtime for running AI agents *inside* a multi-tenant Fellow application with security built in from the start:

- **Provider failover:** pass an array of providers (`[primary, backup]`); transient `429`, `5xx`, timeout, network errors, and `404` unavailable-model responses (`failoverOnNotFound`, default `true`) fall through automatically while other `4xx` client errors fail fast.
- **Per-tenant token budgets:** set `quota: { limit, period }` (`'day' | 'month' | 'total'`) to enforce limits through `fellow_quotas`. The estimated input (system message and prompt) is reserved *before* calling any LLM provider, and what the run really spent beyond it (answers, tool rounds) is charged when it ends, also when it fails or is interrupted. The run that crosses the limit finishes; the next one answers `429 quota.exceeded`.
- **Cost & partial usage tracking:** `usage` keeps provider-reported `cost` and `raw` payload (e.g. OpenRouter `usage.cost`); failed multi-step runs throw `AiRunError` carrying the partial `usage` and `steps` already spent.
- **A monthly ceiling in dollars (*Preview*):** `operations: { budget: { ai: { perTenantMonthlyUsd: 200 } } }` in `app.ts` adds up the reported `cost` of every agent by tenant and calendar month (UTC), also when the transaction of whoever asked is undone. Past it, runs answer `429 quota.exceeded` before the provider is called (`fellow docs operations`). What a provider does not report is not counted: the log says so once per agent (`ai.cost_unknown`), and a stream that was interrupted usually has no cost. Runs without a tenant have no ceiling.
- **Automatic PII/secret redaction:** prompts, tool arguments and tool outputs pass through Fellow's `redact()` (respecting `redactKeys` in `app.ts`) before hitting logs or audit rows.
- **Hash-chained audit trail:** every run (`ai.run`) and tool execution (`ai.tool`) records model, provider, token usage, latency and outcome in `fellow_audit_log` (numeric `inputTokens`/`outputTokens`/`totalTokens`/`cost` counters are preserved for `/__fellow/ops` aggregation while string secrets remain redacted). The prompt itself is not recorded, only its length (`promptChars`): the audit log cannot be erased. `auditPrompt: true` on the agent keeps its first 120 characters, redacted.
- **Permission, approval, witness & replay-lock gates on tools:** tools declare `permission`, `requiresApproval`, or `destructive`. Every tool forwards its Zod/Standard Schema JSON Schema to the model. Missing permissions throw `403`; sensitive tools pause with `status: 'awaiting-approval'` and a canonical SHA-256 `digest`; once approved, an atomic tenant-scoped lock (`cache.add`, configurable via `approvalLockTtlSeconds`) rejects concurrent replays with `409 ai.approval_already_used`. Add an optional `witness(input, ctx)` snapshot to bind approvals to live database/resource state (`pendingApproval.stateDigest` is included in `digest`): tools with `witness` require `approvedDigests: [pending.digest]` or `onApproval`, and reject state drift between approval and execution with `409 ai.approval_state_changed`.
- **Structured output validation:** pass `output: z.object(...)` to `agent.run()` to parse JSON (stripping optional markdown fences), validate it with Fellow's schema validator, and return typed `result.data`.
- **Streaming SSE (`agent.stream` + `toSseResponse`):** streams deltas with `stream_options: { include_usage: true }`, fails over before the first emitted token, aborts upstream `fetch()` when the client disconnects, disables Bun's 10 s idle timeout, and sends `: ping` heartbeats. Consume it in Vue or React with `useAiStream` from `@fellowframework/vue/ai` or `@fellowframework/react/ai` (supports POST, CSRF tokens, and `stop()`).
- **Safe `pgvector` search (`vectorSearch` / `buildVectorSearchSql`):** validates all SQL identifiers, sets transaction-local `hnsw.iterative_scan = 'relaxed_order'` (preventing under-filled results under `FORCE ROW LEVEL SECURITY`), and re-sorts exact cosine distance in an outer `ORDER BY distance ASC` to avoid unsorted HNSW cosine scans (`pgvector/pgvector#1089`).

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

// Other fields that the provider takes go in `body` (Preview), with every request: a second provider for another use costs one line.
const short = openaiCompatibleProvider({
  name: 'openai-short',
  baseUrl: 'https://api.openai.com/v1',
  apiKey: process.env.OPENAI_API_KEY,
  model: 'gpt-5-mini',
  body: { max_completion_tokens: 300, reasoning_effort: 'low' },
})

const archiveDocument = defineAiTool({
  name: 'records.archive',
  description: 'Archive a document',
  input: z.object({ id: z.string() }),
  permission: 'records.document.archive',
  requiresApproval: true,
  async witness({ id }) {
    // Re-read before execution to prevent TOCTOU races after human approval.
    const [row] = await sql<{ status: string; updated_at: Date }>`select status, updated_at from records_documents where id = ${id}`
    return row ?? null
  },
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
  // Show result.pendingApproval to a human, then rerun with approvedDigests: [result.pendingApproval.digest]
  // (or approvedTools: [result.pendingApproval.tool] for tools without `witness`).
}
```

## Streaming to the browser

A route streams when it declares `contentType: 'text/event-stream'` and returns the `Response` of `toSseResponse()`. The
request goes through authentication, tenant, CSRF and input validation like any other:

```ts
import { defineRoute, z } from '@fellowframework/core'
import { toSseResponse } from '@fellowframework/core/ai'
import { assistant } from '../services/assistant'

export default defineRoute({
  id: 'records.assistant.stream',
  method: 'POST',
  path: '/api/records/assistant',
  input: { body: z.object({ prompt: z.string().min(1).max(4000) }) },
  output: z.instanceof(Response),
  contentType: 'text/event-stream',
  access: { permission: 'records.document.read' },
  tenant: 'required',
  handler: ({ input, request }) => {
    const abortController = new AbortController()
    return toSseResponse(assistant.stream(input.body.prompt, { signal: abortController.signal }), request, { abortController })
  },
})
```

Read it with `useAiStream('/api/records/assistant')` (`fellow docs vue`, `fellow docs react`).

## Stopping a run

`agent.run(prompt, { signal })` ends when the signal does (*Preview*): the request to the provider is dropped, no other step or tool begins, and the
error is `ai.aborted` (499). A tool that has begun goes to its end. Without a signal, only the time limit ends a run.

## FAQ

**Does `@fellowframework/core/ai` pull in vendor SDKs?**
No. `openaiCompatibleProvider` uses Bun's native `fetch` with `AbortSignal.timeout()` and works with OpenAI, OpenRouter, Gemini compatibility endpoints, Ollama, vLLM, or any OpenAI-compatible gateway. Use `createAiProvider()` to plug in any custom provider directly.

**How does it differ from Laravel AI SDK?**
Every call is wired to Fellow's existing tenant isolation, `fellow_quotas`, `redact()` / `redactKeys`, hash-chained `fellow_audit_log`, and permission/approval gates without extra packages or separate infrastructure. View per-tenant run and token totals directly in the Operations Dashboard (`fellow docs operations`).
