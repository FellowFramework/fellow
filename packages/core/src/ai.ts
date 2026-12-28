import { record, type AuditOutcome } from './audit'
import { HEARTBEAT_MS } from './broadcast'
import { cache } from './cache'
import { getContext, hasPermission, runAsTenant, type Identity } from './context'
import { query as dbQuery, transaction } from './db'
import { FellowError, errors } from './errors'
import { log, redact } from './logger'
import { spend } from './operations'
import { aiBudget, consumeQuota, defineQuota, quotaUsage, recordQuotaUsage, type QuotaDefinition } from './quota'
import { toJsonSchema, validate, type Schema } from './validation'

export interface AiUsage {
  inputTokens: number
  outputTokens: number
  totalTokens: number
  /** Provider-reported monetary cost when available (e.g. OpenRouter `usage.cost`). */
  cost?: number
  /** Unmodified usage payload returned by the last provider step. */
  raw?: Record<string, unknown>
}

/** Error thrown when an AI run fails after partial execution, preserving spent `usage` and `steps`. */
export class AiRunError extends FellowError {
  readonly usage: AiUsage
  readonly steps: number
  readonly provider: string
  readonly model: string

  constructor(
    code: string,
    message: string,
    meta: { status?: number; cause?: unknown; usage: AiUsage; steps: number; provider: string; model: string; details?: unknown },
  ) {
    super(code, message, { status: meta.status, cause: meta.cause, details: meta.details })
    this.name = 'AiRunError'
    this.usage = meta.usage
    this.steps = meta.steps
    this.provider = meta.provider
    this.model = meta.model
  }
}

export interface AiMessage {
  role: 'system' | 'user' | 'assistant' | 'tool'
  content: string
  name?: string
  toolCallId?: string
}

export interface AiToolCall {
  id: string
  name: string
  arguments: Record<string, unknown>
}

export interface AiToolSpec {
  name: string
  description: string
  inputSchema?: Record<string, unknown>
}

export interface AiGenerateRequest {
  messages: AiMessage[]
  tools: AiToolSpec[]
  signal?: AbortSignal
}

export interface AiGenerateResponse {
  text?: string
  toolCalls?: AiToolCall[]
  usage?: Partial<AiUsage>
}

export interface AiStreamChunk {
  type: 'delta' | 'usage' | 'done'
  text?: string
  usage?: Partial<AiUsage>
}

export interface AiStreamEvent {
  type: 'delta' | 'usage' | 'done' | 'error'
  text?: string
  usage?: AiUsage
  provider?: string
  model?: string
  code?: string
  message?: string
  durationMs?: number
}

export interface AiProvider {
  readonly name: string
  readonly model: string
  generate(request: AiGenerateRequest): Promise<AiGenerateResponse>
  stream?(request: AiGenerateRequest): AsyncIterable<AiStreamChunk>
}

export interface AiTool<TInput = unknown, TOutput = unknown> {
  name: string
  description: string
  /** Input schema validated before execution (Zod / Standard Schema). */
  input: Schema<TInput>
  /** Permission required on the caller's identity before executing this tool. */
  permission?: string
  /** When true, the tool pauses and returns `awaiting-approval` unless explicitly approved. */
  requiresApproval?: boolean
  /** Alias indicating a destructive action; also enforces the human-approval gate. */
  destructive?: boolean
  /**
   * Optional state snapshot read before human approval and re-read immediately before execution.
   * Binds approval to the observed database/resource state to prevent TOCTOU races (`409 ai.approval_state_changed`).
   */
  witness?(input: TInput, ctx: { identity: Identity | null; tenantId: string | null }): Promise<unknown> | unknown
  execute(input: TInput, ctx: { identity: Identity | null; tenantId: string | null; stateDigest?: string }): Promise<TOutput> | TOutput
}

export interface AiQuotaPolicy {
  /** Maximum tokens allowed per tenant within `period`. */
  limit: number
  /** Reset period in `fellow_quotas` (default: `'day'`). */
  period?: QuotaDefinition['period']
  /** Quota key name in `fellow_quotas`. Default: `ai.tokens.<agent.id>`. */
  name?: string
}

export interface AiPendingApproval {
  tool: string
  arguments: Record<string, unknown>
  /** SHA-256 digest binding any human approval to this exact tool, arguments, and (when declared) `witness` state. */
  digest: string
  /** SHA-256 digest of the `tool.witness()` snapshot captured when pausing for approval. */
  stateDigest?: string
}

export interface AiAgentConfig {
  id: string
  /** Single provider or ordered failover chain. */
  provider: AiProvider | AiProvider[]
  system?: string
  tools?: AiTool<any, any>[]
  /** Optional per-tenant token budget enforced via Fellow's quota system. */
  quota?: AiQuotaPolicy
  /** Maximum model/tool rounds per run. Default: 5. */
  maxSteps?: number
  /** Per-provider request timeout in milliseconds. Default: 30_000. */
  timeoutMs?: number
  /** Automatically redact prompts, tool arguments and outputs in logs/audit. Default: true. */
  redact?: boolean
  /**
   * Keep the first 120 characters of the prompt (redacted) in the audit log. Default: false. The audit log cannot be
   * edited or erased, and a prompt is often text of the person using the application.
   */
  auditPrompt?: boolean
  /** Fail over to the next provider when a model/endpoint returns HTTP 404 (e.g. unavailable model). Default: true. */
  failoverOnNotFound?: boolean
  /** TTL in seconds for the atomic replay lock preventing concurrent double-execution of approved tools. Default: 300. */
  approvalLockTtlSeconds?: number
}

export interface AiRunOptions<TOutput = unknown> {
  identity?: Identity | null
  tenantId?: string | null
  /** Cancels the run: the request to the provider ends, and no other provider, step or tool starts. */
  signal?: AbortSignal
  /** Tool names explicitly approved by a human for this run. Tools declaring `witness` require `approvedDigests` or `onApproval`. */
  approvedTools?: string[]
  /** Approval digests (`pendingApproval.digest`) explicitly approved by a human, binding execution to exact arguments and `witness` state. */
  approvedDigests?: string[]
  /** Optional callback to approve sensitive tool calls interactively. */
  onApproval?: (pending: AiPendingApproval) => Promise<boolean> | boolean
  /** Optional atomic claim hook for approved tool digests (defaults to `cache.add`). Return false to reject replays. */
  claimApproval?: (key: string, ttlSeconds: number) => Promise<boolean>
  /** Optional schema to parse and validate the final text as structured JSON output. */
  output?: Schema<TOutput>
  /** Replaces the quota: called before the model with the estimated input. What the run really spent is in `result.usage`. */
  quotaCheck?: (input: { name: string; tenantId: string; limit: number; period: QuotaDefinition['period']; tokens: number }) => Promise<void> | void
  /** Optional audit hook override (used by tests without a database). */
  onAudit?: (entry: { action: string; outcome: AuditOutcome; data: Record<string, unknown> }) => Promise<void> | void
}

export interface AiRunResult<TOutput = unknown> {
  status: 'completed' | 'awaiting-approval'
  text: string
  /** Validated structured result when `options.output` is provided and the run completed. */
  data?: TOutput
  steps: number
  toolCalls: { name: string; ok: boolean; status: 'executed' | 'awaiting-approval' | 'denied' | 'error' }[]
  usage: AiUsage
  provider: string
  model: string
  durationMs: number
  pendingApproval?: AiPendingApproval
}

const DEFAULT_MAX_STEPS = 5
const DEFAULT_TIMEOUT_MS = 30_000
const DEFAULT_APPROVAL_LOCK_TTL_SECONDS = 300
const DEFAULT_QUOTA_PERIOD: QuotaDefinition['period'] = 'day'

export function createAiProvider(config: AiProvider): AiProvider {
  return config
}

export function defineAiTool<TInput, TOutput>(tool: AiTool<TInput, TOutput>): AiTool<TInput, TOutput> {
  if (!tool.name.trim()) throw new FellowError('ai.invalid_tool', 'AI tool name is required.')
  return tool
}

function isRetryableProviderError(cause: unknown, failoverOnNotFound: boolean): boolean {
  if (cause instanceof FellowError) return cause.status === 429 || cause.status >= 500 || (failoverOnNotFound && cause.status === 404)
  if (cause && typeof cause === 'object') {
    const status = (cause as { status?: unknown }).status
    if (typeof status === 'number') return status === 429 || status >= 500 || (failoverOnNotFound && status === 404)
    const name = (cause as { name?: unknown }).name
    if (name === 'TimeoutError' || name === 'AbortError') return true
  }
  return cause instanceof TypeError
}

function safeToolJsonSchema(schema: Schema): Record<string, unknown> {
  try {
    return toJsonSchema(schema)
  } catch {
    return { type: 'object', properties: {} }
  }
}

function parseJsonOutput(text: string): unknown {
  const trimmed = text.trim()
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed)
  return JSON.parse(fenced ? fenced[1]! : trimmed)
}

/**
 * Minimal, dependency-free provider for any OpenAI-compatible Chat Completions endpoint
 * (OpenAI, OpenRouter, Gemini compatibility endpoint, Ollama, vLLM).
 */
export function openaiCompatibleProvider(config: {
  name?: string
  baseUrl: string
  apiKey?: string
  model: string
  timeoutMs?: number
  headers?: Record<string, string>
  /**
   * Other fields the provider takes, sent with every request: `{ max_tokens: 800, reasoning_effort: 'low' }`. The ones that
   * carry the conversation (`model`, `messages`, `tools`, `stream`) are of the agent, and stay as it wrote them.
   */
  body?: Record<string, unknown>
}): AiProvider {
  const endpoint = `${config.baseUrl.replace(/\/+$/, '')}/chat/completions`
  const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const others = { ...config.body, tools: undefined, stream: undefined }
  return {
    name: config.name ?? 'openai-compatible',
    model: config.model,
    async generate(request) {
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(config.apiKey ? { authorization: `Bearer ${config.apiKey}` } : {}),
          ...(config.headers ?? {}),
        },
        body: JSON.stringify({
          ...others,
          model: config.model,
          messages: request.messages.map((m) => ({
            role: m.role,
            content: m.content,
            ...(m.name ? { name: m.name } : {}),
            ...(m.toolCallId ? { tool_call_id: m.toolCallId } : {}),
          })),
          ...(request.tools.length > 0
            ? {
                tools: request.tools.map((t) => ({
                  type: 'function',
                  function: { name: t.name, description: t.description, parameters: t.inputSchema ?? { type: 'object', properties: {} } },
                })),
              }
            : {}),
        }),
        signal: request.signal ?? AbortSignal.timeout(timeoutMs),
      })
      if (!response.ok) {
        const text = await response.text().catch(() => '')
        throw new FellowError('ai.provider_error', `AI provider "${config.name ?? 'openai-compatible'}" responded ${response.status}.`, {
          status: response.status,
          details: { body: text.slice(0, 300) },
        })
      }
      const payload = (await response.json()) as {
        choices?: { message?: { content?: string | null; tool_calls?: { id?: string; function?: { name?: string; arguments?: string } }[] } }[]
        usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number; cost?: number; [key: string]: unknown }
      }
      const message = payload.choices?.[0]?.message
      const toolCalls: AiToolCall[] = (message?.tool_calls ?? [])
        .filter((call) => call.function?.name)
        .map((call, idx) => {
          let args: Record<string, unknown> = {}
          try {
            const parsed = JSON.parse(call.function!.arguments ?? '{}')
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) args = parsed as Record<string, unknown>
          } catch {
            // Invalid JSON arguments will be rejected by tool schema validation.
          }
          return { id: call.id ?? `call_${idx + 1}`, name: call.function!.name!, arguments: args }
        })
      const inputTokens = payload.usage?.prompt_tokens ?? 0
      const outputTokens = payload.usage?.completion_tokens ?? 0
      const cost = typeof payload.usage?.cost === 'number' && Number.isFinite(payload.usage.cost) ? payload.usage.cost : undefined
      return {
        text: message?.content ?? '',
        toolCalls,
        usage: {
          inputTokens,
          outputTokens,
          totalTokens: payload.usage?.total_tokens ?? inputTokens + outputTokens,
          ...(cost !== undefined && { cost }),
          ...(payload.usage && { raw: payload.usage }),
        },
      }
    },
    async *stream(request) {
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'text/event-stream',
          ...(config.apiKey ? { authorization: `Bearer ${config.apiKey}` } : {}),
          ...(config.headers ?? {}),
        },
        body: JSON.stringify({
          ...others,
          model: config.model,
          stream: true,
          stream_options: { include_usage: true },
          messages: request.messages.map((m) => ({
            role: m.role,
            content: m.content,
            ...(m.name ? { name: m.name } : {}),
            ...(m.toolCallId ? { tool_call_id: m.toolCallId } : {}),
          })),
        }),
        signal: request.signal ?? AbortSignal.timeout(timeoutMs),
      })
      if (!response.ok || !response.body) {
        const text = await response.text().catch(() => '')
        throw new FellowError('ai.provider_error', `AI provider "${config.name ?? 'openai-compatible'}" responded ${response.status}.`, {
          status: response.status,
          details: { body: text.slice(0, 300) },
        })
      }
      const reader = response.body.getReader()
      const decoder = new TextDecoder()
      let buffer = ''
      try {
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          buffer += decoder.decode(value, { stream: true })
          const lines = buffer.split('\n')
          buffer = lines.pop() ?? ''
          for (const rawLine of lines) {
            const line = rawLine.trim()
            if (!line.startsWith('data:')) continue
            const data = line.slice(5).trim()
            if (!data) continue
            if (data === '[DONE]') {
              yield { type: 'done' }
              return
            }
            let chunk: {
              choices?: { delta?: { content?: string | null } }[]
              usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number; cost?: number; [key: string]: unknown }
            }
            try {
              chunk = JSON.parse(data)
            } catch {
              continue
            }
            const delta = chunk.choices?.[0]?.delta?.content
            if (typeof delta === 'string' && delta.length > 0) {
              yield { type: 'delta', text: delta }
            }
            if (chunk.usage) {
              const inputTokens = chunk.usage.prompt_tokens ?? 0
              const outputTokens = chunk.usage.completion_tokens ?? 0
              const cost = typeof chunk.usage.cost === 'number' && Number.isFinite(chunk.usage.cost) ? chunk.usage.cost : undefined
              yield {
                type: 'usage',
                usage: {
                  inputTokens,
                  outputTokens,
                  totalTokens: chunk.usage.total_tokens ?? inputTokens + outputTokens,
                  ...(cost !== undefined && { cost }),
                  raw: chunk.usage,
                },
              }
            }
          }
        }
        yield { type: 'done' }
      } finally {
        await reader.cancel().catch(() => undefined)
      }
    },
  }
}

function canonicalJson(value: unknown): string {
  if (value instanceof Date) return JSON.stringify(value.toISOString())
  if (typeof value === 'bigint') return JSON.stringify(value.toString())
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(',')}]`
  if (value && typeof value === 'object') {
    const entries = Object.keys(value as Record<string, unknown>)
      .sort()
      .filter((key) => (value as Record<string, unknown>)[key] !== undefined)
      .map((key) => `${JSON.stringify(key)}:${canonicalJson((value as Record<string, unknown>)[key])}`)
    return `{${entries.join(',')}}`
  }
  return JSON.stringify(value ?? null)
}

function sha256(text: string): string {
  return new Bun.CryptoHasher('sha256').update(text).digest('hex')
}

function digestApproval(tool: string, args: Record<string, unknown>, stateDigest?: string): string {
  return sha256(canonicalJson(stateDigest === undefined ? [tool, args] : [tool, args, stateDigest]))
}

function estimateTokens(text: string): number {
  return Math.max(1, Math.ceil(text.length / 4))
}

function normalizeUsage(raw: Partial<AiUsage> | undefined, fallbackInput: number, fallbackOutput: number): AiUsage {
  const inputTokens = Math.max(0, raw?.inputTokens ?? fallbackInput)
  const outputTokens = Math.max(0, raw?.outputTokens ?? fallbackOutput)
  const totalTokens = Math.max(inputTokens + outputTokens, raw?.totalTokens ?? 0)
  const cost = typeof raw?.cost === 'number' && Number.isFinite(raw.cost) ? raw.cost : undefined
  return {
    inputTokens,
    outputTokens,
    totalTokens,
    ...(cost !== undefined && { cost }),
    ...(raw?.raw && { raw: raw.raw }),
  }
}

/**
 * Defines a multi-tenant, audited, quota-enforced AI agent built on Fellow's security primitives:
 * - Provider failover chain on 429/5xx/timeouts (and 404 unavailable models by default)
 * - Per-tenant token budgets via `fellow_quotas`
 * - Automatic PII/secret redaction in logs and audit records
 * - Permission checks, human approval gates, and atomic replay locks on destructive tools
 * - Structured output validation and preserved partial usage/cost on failures
 */
export function defineAgent(config: AiAgentConfig) {
  const providers = Array.isArray(config.provider) ? config.provider : [config.provider]
  if (providers.length === 0) throw new FellowError('ai.no_provider', `Agent "${config.id}" requires at least one AI provider.`)
  const tools = new Map((config.tools ?? []).map((tool) => [tool.name, tool]))
  const toolSpecs: AiToolSpec[] = (config.tools ?? []).map((tool) => ({
    name: tool.name,
    description: tool.description,
    inputSchema: safeToolJsonSchema(tool.input),
  }))
  const maxSteps = Math.max(1, Math.min(20, config.maxSteps ?? DEFAULT_MAX_STEPS))
  const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const shouldRedact = config.redact !== false
  const failoverOnNotFound = config.failoverOnNotFound !== false
  const approvalLockTtlSeconds = Math.max(1, config.approvalLockTtlSeconds ?? DEFAULT_APPROVAL_LOCK_TTL_SECONDS)

  const quotaDef: QuotaDefinition | null = config.quota
    ? defineQuota({
        name: config.quota.name ?? `ai.tokens.${config.id}`,
        description: `Token budget for AI agent "${config.id}".`,
        limit: config.quota.limit,
        period: config.quota.period ?? DEFAULT_QUOTA_PERIOD,
      })
    : null

  const emitAudit = async (
    action: string,
    outcome: AuditOutcome,
    data: Record<string, unknown>,
    tenantId: string | null,
    options: AiRunOptions,
  ) => {
    const safeData = shouldRedact ? (redact(data) as Record<string, unknown>) : data
    // Preserve numeric usage telemetry (logger's generic `token` key rule would otherwise mask token counts).
    if (shouldRedact && data.usage && typeof data.usage === 'object') {
      const rawUsage = data.usage as Partial<AiUsage>
      safeData.usage = {
        inputTokens: rawUsage.inputTokens ?? 0,
        outputTokens: rawUsage.outputTokens ?? 0,
        totalTokens: rawUsage.totalTokens ?? 0,
        ...(rawUsage.cost !== undefined && { cost: rawUsage.cost }),
      }
    }
    if (options.onAudit) {
      await options.onAudit({ action, outcome, data: safeData })
      return
    }
    if (!tenantId || !process.env.DATABASE_URL) return
    try {
      // The provider was called, whatever happens to the transaction around it.
      await record(action, { outcome, resource: { type: 'ai_agent', id: config.id }, data: safeData }, false)
    } catch (cause) {
      log.warn('ai.audit_failed', { agent: config.id, error: cause instanceof Error ? cause.message : String(cause) })
    }
  }

  const checkQuota = async (tenantId: string | null, tokens: number, options: AiRunOptions) => {
    if (!quotaDef || !tenantId) return
    if (options.quotaCheck) {
      await options.quotaCheck({ name: quotaDef.name, tenantId, limit: quotaDef.limit, period: quotaDef.period, tokens })
      return
    }
    if (!process.env.DATABASE_URL) return
    if (getContext()?.tenantId === tenantId) await consumeQuota(quotaDef, tokens)
    else await runAsTenant(tenantId, () => consumeQuota(quotaDef, tokens))
  }

  /**
   * Charges what the run spent beyond the reservation: answers, tool rounds and a longer input than estimated. It may
   * pass the limit, and then the next run is refused. A paid answer is never lost because this failed.
   */
  const settleQuota = async (tenantId: string | null, reserved: number, usage: AiUsage, options: AiRunOptions) => {
    const rest = usage.totalTokens - reserved
    if (!quotaDef || !tenantId || options.quotaCheck || rest <= 0 || !process.env.DATABASE_URL) return
    try {
      if (getContext()?.tenantId === tenantId) await recordQuotaUsage(quotaDef, rest)
      else await runAsTenant(tenantId, () => recordQuotaUsage(quotaDef, rest))
    } catch (cause) {
      log.warn('ai.quota_settle_failed', { agent: config.id, units: rest, error: cause instanceof Error ? cause.message : String(cause) })
    }
  }

  /** `operations.budget.ai` is read in each run: agents are defined before app.ts is loaded. */
  const checkBudget = async (tenantId: string | null) => {
    const budget = aiBudget()
    if (!budget || !tenantId || !process.env.DATABASE_URL) return
    const { used, limit, period } = await runAsTenant(tenantId, () => quotaUsage(budget))
    if (used >= limit) throw new FellowError('quota.exceeded', `The AI budget of this tenant for ${period} is spent.`, { status: 429, details: { quota: budget.name, limit, period } })
  }

  let costUnknown = false
  /** Charges what the providers say the run cost, whatever its end was. A paid answer is never lost because this failed. */
  const chargeBudget = async (tenantId: string | null, usage: AiUsage, provider: AiProvider) => {
    const budget = aiBudget()
    if (!budget || !tenantId || !process.env.DATABASE_URL || usage.totalTokens === 0) return
    if (usage.cost === undefined) {
      if (!costUnknown) log.warn('ai.cost_unknown', { agent: config.id, provider: provider.name, model: provider.model, hint: 'The provider did not say what the run cost, so `operations.budget.ai` does not see it.' })
      costUnknown = true
      return
    }
    try {
      // Apart from the transaction of whoever calls: the provider charges for a run also when that one is undone, and until
      // it ended every other run of the tenant would wait here.
      await runAsTenant(tenantId, () => spend(budget, tenantId, Math.ceil(usage.cost! * 1_000_000)))
    } catch (cause) {
      log.warn('ai.budget_charge_failed', { agent: config.id, cost: usage.cost, error: cause instanceof Error ? cause.message : String(cause) })
    }
  }

  const auditedPrompt = (prompt: string) => ({
    promptChars: prompt.length,
    ...(config.auditPrompt && { promptPreview: (shouldRedact ? String(redact(prompt)) : prompt).slice(0, 120) }),
  })

  const callWithFailover = async (request: AiGenerateRequest): Promise<{ response: AiGenerateResponse; provider: AiProvider }> => {
    let lastError: unknown
    for (let i = 0; i < providers.length; i++) {
      const provider = providers[i]!
      try {
        const signal = AbortSignal.any([AbortSignal.timeout(timeoutMs), ...(request.signal ? [request.signal] : [])])
        const response = await provider.generate({ ...request, signal })
        return { response, provider }
      } catch (cause) {
        lastError = cause
        if (request.signal?.aborted || i === providers.length - 1 || !isRetryableProviderError(cause, failoverOnNotFound)) throw cause
        log.warn('ai.provider_failover', {
          agent: config.id,
          from: provider.name,
          to: providers[i + 1]!.name,
          reason: cause instanceof Error ? cause.message : String(cause),
        })
      }
    }
    throw lastError instanceof Error ? lastError : new FellowError('ai.provider_error', 'All AI providers failed.', { status: 503 })
  }

  return {
    id: config.id,
    providers: providers.map((p) => ({ name: p.name, model: p.model })),
    tools: [...tools.keys()],
    async run<TOutput = unknown>(prompt: string, options: AiRunOptions<TOutput> = {}): Promise<AiRunResult<TOutput>> {
      const started = performance.now()
      const ctx = getContext()
      const identity = options.identity ?? ctx?.identity ?? null
      const tenantId = options.tenantId ?? ctx?.tenantId ?? identity?.tenantId ?? null
      const reserved = estimateTokens(`${config.system ?? ''}${prompt}`)

      const messages: AiMessage[] = [
        ...(config.system ? [{ role: 'system' as const, content: config.system }] : []),
        { role: 'user', content: prompt },
      ]
      const usage: AiUsage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 }
      const toolCalls: AiRunResult['toolCalls'] = []
      let lastProvider = providers[0]!
      let finalText = ''
      let steps = 0

      try {
        // Reserve estimated input tokens up front so an exhausted tenant never triggers an LLM call.
        await checkBudget(tenantId)
        await checkQuota(tenantId, reserved, options)

        for (steps = 1; steps <= maxSteps; steps++) {
          options.signal?.throwIfAborted()
          const { response, provider } = await callWithFailover({ messages, tools: toolSpecs, signal: options.signal })
          lastProvider = provider
          const stepUsage = normalizeUsage(response.usage, reserved, estimateTokens(response.text ?? ''))
          usage.inputTokens += stepUsage.inputTokens
          usage.outputTokens += stepUsage.outputTokens
          usage.totalTokens += stepUsage.totalTokens
          if (stepUsage.cost !== undefined) usage.cost = (usage.cost ?? 0) + stepUsage.cost
          if (stepUsage.raw) usage.raw = stepUsage.raw
          finalText = response.text ?? ''

          const calls = response.toolCalls ?? []
          if (calls.length === 0) break

          for (const call of calls) {
            options.signal?.throwIfAborted()
            const tool = tools.get(call.name)
            if (!tool) {
              toolCalls.push({ name: call.name, ok: false, status: 'error' })
              messages.push({ role: 'tool', toolCallId: call.id, name: call.name, content: JSON.stringify({ error: 'Unknown tool.' }) })
              continue
            }
            if (tool.permission && (!identity || !hasPermission(identity, tool.permission))) {
              toolCalls.push({ name: tool.name, ok: false, status: 'denied' })
              await emitAudit('ai.tool', 'denied', { tool: tool.name, permission: tool.permission, reason: 'missing_permission' }, tenantId, options)
              throw errors.forbidden(tool.permission)
            }
            const parsed = await validate(tool.input, call.arguments)
            if (!parsed.ok) {
              toolCalls.push({ name: tool.name, ok: false, status: 'error' })
              messages.push({ role: 'tool', toolCallId: call.id, name: tool.name, content: JSON.stringify({ error: 'Invalid tool input.', issues: parsed.issues }) })
              continue
            }
            let stateDigest: string | undefined
            if (tool.requiresApproval || tool.destructive) {
              const safeArgs = shouldRedact ? (redact(call.arguments) as Record<string, unknown>) : call.arguments
              if (tool.witness) {
                stateDigest = sha256(canonicalJson(await tool.witness(parsed.value, { identity, tenantId })))
              }
              const pending: AiPendingApproval = {
                tool: tool.name,
                arguments: safeArgs,
                digest: digestApproval(tool.name, call.arguments, stateDigest),
                ...(stateDigest !== undefined && { stateDigest }),
              }
              const digestApproved = Boolean(options.approvedDigests?.includes(pending.digest))
              const nameApproved = Boolean(options.approvedTools?.includes(tool.name))
              if (nameApproved && !digestApproved && options.approvedDigests && options.approvedDigests.length > 0) {
                throw new FellowError('ai.approval_state_changed', `Approval digest for tool "${tool.name}" no longer matches the current arguments or state.`, {
                  status: 409,
                  details: { tool: tool.name, currentDigest: pending.digest, ...(stateDigest !== undefined && { stateDigest }) },
                })
              }
              const preApproved = digestApproved || (!tool.witness && nameApproved)
              const allowed = preApproved || (options.onApproval ? await options.onApproval(pending) : false)
              if (!allowed) {
                toolCalls.push({ name: tool.name, ok: false, status: 'awaiting-approval' })
                const durationMs = Math.round(performance.now() - started)
                await emitAudit('ai.run', 'success', { status: 'awaiting-approval', tool: tool.name, ...(stateDigest !== undefined && { stateDigest }), provider: lastProvider.name, model: lastProvider.model, usage, durationMs }, tenantId, options)
                return {
                  status: 'awaiting-approval',
                  text: finalText,
                  steps,
                  toolCalls,
                  usage,
                  provider: lastProvider.name,
                  model: lastProvider.model,
                  durationMs,
                  pendingApproval: pending,
                }
              }
              if (!preApproved && tool.witness) {
                const afterStateDigest = sha256(canonicalJson(await tool.witness(parsed.value, { identity, tenantId })))
                if (afterStateDigest !== stateDigest) {
                  throw new FellowError('ai.approval_state_changed', `State witnessed for tool "${tool.name}" changed while awaiting approval.`, {
                    status: 409,
                    details: { tool: tool.name, expectedStateDigest: stateDigest, currentStateDigest: afterStateDigest },
                  })
                }
              }
              const claimKey = `ai:approval:${config.id}:${pending.digest}`
              const claimed = options.claimApproval
                ? await options.claimApproval(claimKey, approvalLockTtlSeconds)
                : tenantId && getContext()?.tenantId !== tenantId
                  ? await runAsTenant(tenantId, () => cache.add(claimKey, '1', approvalLockTtlSeconds))
                  : await cache.add(claimKey, '1', approvalLockTtlSeconds)
              if (!claimed) {
                throw new FellowError('ai.approval_already_used', `Approval for tool "${tool.name}" was already claimed or executed.`, { status: 409, details: { tool: tool.name, digest: pending.digest } })
              }
            }
            const output = await tool.execute(parsed.value, { identity, tenantId, ...(stateDigest !== undefined && { stateDigest }) })
            toolCalls.push({ name: tool.name, ok: true, status: 'executed' })
            const safeOutput = shouldRedact ? redact(output) : output
            await emitAudit('ai.tool', 'success', { tool: tool.name, arguments: call.arguments, ...(stateDigest !== undefined && { stateDigest }), ok: true }, tenantId, options)
            messages.push({ role: 'tool', toolCallId: call.id, name: tool.name, content: JSON.stringify(safeOutput) })
          }
        }

        let data: TOutput | undefined
        if (options.output) {
          let parsedJson: unknown
          try {
            parsedJson = parseJsonOutput(finalText)
          } catch (cause) {
            throw new FellowError('ai.output_invalid', 'AI response was not valid JSON for the declared output schema.', { status: 502, cause })
          }
          const validated = validate<TOutput>(options.output, parsedJson)
          if (!validated.ok) {
            throw new FellowError('ai.output_invalid', 'AI response did not match the declared output schema.', { status: 502, details: { issues: validated.issues } })
          }
          data = validated.value
        }

        const durationMs = Math.round(performance.now() - started)
        await emitAudit(
          'ai.run',
          'success',
          { status: 'completed', ...auditedPrompt(prompt), provider: lastProvider.name, model: lastProvider.model, steps, toolCalls, usage, durationMs },
          tenantId,
          options,
        )
        return {
          status: 'completed',
          text: finalText,
          ...(data !== undefined && { data }),
          steps,
          toolCalls,
          usage,
          provider: lastProvider.name,
          model: lastProvider.model,
          durationMs,
        }
      } catch (cause) {
        const durationMs = Math.round(performance.now() - started)
        // 499: whoever asked is not waiting any more.
        const [code, status] = cause instanceof FellowError ? [cause.code, cause.status] : options.signal?.aborted ? ['ai.aborted', 499] : ['ai.run_failed', 500]
        const message = cause instanceof Error ? cause.message : String(cause)
        await emitAudit(
          'ai.run',
          status === 403 ? 'denied' : 'failure',
          { provider: lastProvider.name, model: lastProvider.model, error: message, steps, usage, durationMs },
          tenantId,
          options,
        )
        throw new AiRunError(code, message, {
          status,
          cause,
          usage: { ...usage },
          steps,
          provider: lastProvider.name,
          model: lastProvider.model,
          details: cause instanceof FellowError ? cause.details : undefined,
        })
      } finally {
        await settleQuota(tenantId, reserved, usage, options)
        await chargeBudget(tenantId, usage, lastProvider)
      }
    },
    async *stream(prompt: string, options: AiRunOptions = {}): AsyncIterable<AiStreamEvent> {
      const started = performance.now()
      const ctx = getContext()
      const identity = options.identity ?? ctx?.identity ?? null
      const tenantId = options.tenantId ?? ctx?.tenantId ?? identity?.tenantId ?? null
      const reserved = estimateTokens(`${config.system ?? ''}${prompt}`)
      const messages: AiMessage[] = [
        ...(config.system ? [{ role: 'system' as const, content: config.system }] : []),
        { role: 'user', content: prompt },
      ]
      const usage: AiUsage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 }
      let activeProvider = providers[0]!
      let emittedText = ''
      let hasDelta = false
      let aborted = false
      const onAbort = () => {
        aborted = true
      }
      options.signal?.addEventListener('abort', onAbort, { once: true })

      try {
        await checkBudget(tenantId)
        await checkQuota(tenantId, reserved, options)
        let lastError: unknown
        for (let i = 0; i < providers.length; i++) {
          activeProvider = providers[i]!
          try {
            const signal = options.signal ?? AbortSignal.timeout(timeoutMs)
            if (activeProvider.stream) {
              for await (const chunk of activeProvider.stream({ messages, tools: toolSpecs, signal })) {
                if (chunk.type === 'delta' && chunk.text) {
                  hasDelta = true
                  emittedText += chunk.text
                  yield { type: 'delta', text: chunk.text, provider: activeProvider.name, model: activeProvider.model }
                } else if (chunk.type === 'usage' && chunk.usage) {
                  const normalized = normalizeUsage(chunk.usage, usage.inputTokens, usage.outputTokens)
                  usage.inputTokens = normalized.inputTokens
                  usage.outputTokens = normalized.outputTokens
                  usage.totalTokens = normalized.totalTokens
                  if (normalized.cost !== undefined) usage.cost = normalized.cost
                  if (normalized.raw) usage.raw = normalized.raw
                  yield { type: 'usage', usage: { ...usage }, provider: activeProvider.name, model: activeProvider.model }
                }
              }
            } else {
              const response = await activeProvider.generate({ messages, tools: toolSpecs, signal })
              if (response.text) {
                hasDelta = true
                emittedText += response.text
                yield { type: 'delta', text: response.text, provider: activeProvider.name, model: activeProvider.model }
              }
              const stepUsage = normalizeUsage(response.usage, reserved, estimateTokens(response.text ?? ''))
              usage.inputTokens += stepUsage.inputTokens
              usage.outputTokens += stepUsage.outputTokens
              usage.totalTokens += stepUsage.totalTokens
              if (stepUsage.cost !== undefined) usage.cost = (usage.cost ?? 0) + stepUsage.cost
              if (stepUsage.raw) usage.raw = stepUsage.raw
            }
            lastError = undefined
            break
          } catch (cause) {
            lastError = cause
            if (hasDelta || options.signal?.aborted || i === providers.length - 1 || !isRetryableProviderError(cause, failoverOnNotFound)) {
              throw cause
            }
            log.warn('ai.provider_failover', {
              agent: config.id,
              from: activeProvider.name,
              to: providers[i + 1]!.name,
              reason: cause instanceof Error ? cause.message : String(cause),
            })
          }
        }
        if (lastError) throw lastError
        if (usage.totalTokens === 0) {
          const fallback = normalizeUsage(undefined, reserved, estimateTokens(emittedText))
          usage.inputTokens = fallback.inputTokens
          usage.outputTokens = fallback.outputTokens
          usage.totalTokens = fallback.totalTokens
        }
        const durationMs = Math.round(performance.now() - started)
        await emitAudit(
          'ai.run',
          'success',
          { status: 'completed', stream: true, ...auditedPrompt(prompt), provider: activeProvider.name, model: activeProvider.model, usage, durationMs },
          tenantId,
          options,
        )
        yield { type: 'done', usage: { ...usage }, provider: activeProvider.name, model: activeProvider.model, durationMs }
      } catch (cause) {
        const durationMs = Math.round(performance.now() - started)
        const status = cause instanceof FellowError ? cause.status : 500
        const code = aborted ? 'ai.aborted' : cause instanceof FellowError ? cause.code : 'ai.stream_error'
        const message = cause instanceof Error ? cause.message : String(cause)
        await emitAudit(
          'ai.run',
          status === 403 ? 'denied' : 'failure',
          { stream: true, provider: activeProvider.name, model: activeProvider.model, error: message, usage, durationMs },
          tenantId,
          options,
        )
        if (!aborted) {
          yield { type: 'error', code, message, usage: { ...usage }, provider: activeProvider.name, model: activeProvider.model, durationMs }
        }
      } finally {
        options.signal?.removeEventListener('abort', onAbort)
        // A stream cut short never reports its usage, but what was emitted was paid for.
        const paid = usage.totalTokens === 0 && emittedText ? normalizeUsage(undefined, reserved, estimateTokens(emittedText)) : usage
        await settleQuota(tenantId, reserved, paid, options)
        await chargeBudget(tenantId, paid, activeProvider)
      }
    },
  }
}

/**
 * Wraps an `AiStreamEvent` iterable in a Nitro/Bun-safe Server-Sent Events `Response`:
 * - Disables Bun's 10 s idle timeout via `runtime.bun.server.timeout(request, 0)`
 * - Emits `: ping` heartbeats below proxies' idle thresholds (`HEARTBEAT_MS`)
 * - Triggers `abortController.abort()` immediately when the client disconnects
 */
export function toSseResponse(
  events: AsyncIterable<AiStreamEvent>,
  request: Request,
  options: { heartbeatMs?: number; abortController?: AbortController } = {},
): Response {
  ;(request as Request & { runtime?: { bun?: { server?: { timeout(req: Request, seconds: number): void } } } }).runtime?.bun?.server?.timeout(request, 0)
  const encoder = new TextEncoder()
  let timer: ReturnType<typeof setInterval> | undefined
  let closed = false
  const close = () => {
    if (closed) return
    closed = true
    clearInterval(timer)
    options.abortController?.abort()
  }
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (payload: string) => {
        if (closed) return
        try {
          controller.enqueue(encoder.encode(payload))
        } catch {
          close()
        }
      }
      timer = setInterval(() => send(': ping\n\n'), options.heartbeatMs ?? HEARTBEAT_MS)
      request.signal.addEventListener('abort', close, { once: true })
      try {
        for await (const event of events) {
          if (closed) break
          send(`data: ${JSON.stringify(event)}\n\n`)
        }
      } finally {
        clearInterval(timer)
        request.signal.removeEventListener('abort', close)
        if (!closed) {
          closed = true
          try {
            controller.close()
          } catch {}
        }
      }
    },
    cancel: close,
  })
  return new Response(stream, {
    headers: {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    },
  })
}

const PG_IDENT = /^[a-z_][a-z0-9_]*$/i

export interface VectorSearchOptions {
  /** Table name (validated identifier; must have RLS enforced for multi-tenant data). */
  table: string
  /** Vector column name (validated identifier). */
  column: string
  /** Query embedding vector (finite numbers). */
  queryVector: number[] | Float32Array
  /** Columns to return alongside `distance` (validated identifiers). */
  select: string[]
  /** Maximum rows to return (1..100, default 10). */
  limit?: number
  /** Optional `hnsw.ef_search` override for recall tuning. */
  efSearch?: number
}

/**
 * Multi-tenant safe `pgvector` cosine similarity search helper:
 * - Validates every SQL identifier strictly and binds the vector as a parameter.
 * - Sets transaction-local `hnsw.iterative_scan = 'relaxed_order'` so `FORCE ROW LEVEL SECURITY` filters do not under-return rows.
 * - Applies an explicit outer `ORDER BY distance ASC` to guard against unsorted HNSW cosine scans (`pgvector/pgvector#1089`).
 */
export function buildVectorSearchSql(options: VectorSearchOptions): { text: string; values: unknown[]; limit: number } {
  if (!PG_IDENT.test(options.table)) throw new FellowError('ai.invalid_identifier', `Invalid table identifier "${options.table}".`)
  if (!PG_IDENT.test(options.column)) throw new FellowError('ai.invalid_identifier', `Invalid column identifier "${options.column}".`)
  if (options.select.length === 0) throw new FellowError('ai.invalid_identifier', 'vectorSearch requires at least one column in `select`.')
  for (const col of options.select) {
    if (!PG_IDENT.test(col)) throw new FellowError('ai.invalid_identifier', `Invalid select column identifier "${col}".`)
  }
  const vec = Array.from(options.queryVector)
  if (vec.length === 0 || vec.some((n) => !Number.isFinite(n))) {
    throw new FellowError('ai.invalid_vector', 'queryVector must be a non-empty array of finite numbers.')
  }
  const limit = Math.max(1, Math.min(100, Math.floor(options.limit ?? 10)))
  const literal = `[${vec.join(',')}]`
  const cols = options.select.map((c) => `"${c}"`).join(', ')
  const text = `
    select ${cols}, distance
    from (
      select ${cols}, ("${options.column}" <=> $1::vector) as distance
      from "${options.table}"
      order by ("${options.column}" <=> $1::vector) asc
      limit $2
    ) as _fellow_vec
    order by distance asc
  `.trim()
  return { text, values: [literal, limit], limit }
}

export async function vectorSearch<T = Record<string, unknown>>(options: VectorSearchOptions): Promise<(T & { distance: number })[]> {
  const { text, values } = buildVectorSearchSql(options)
  return transaction(async () => {
    await dbQuery("select set_config('hnsw.iterative_scan', 'relaxed_order', true)")
    if (options.efSearch !== undefined && Number.isInteger(options.efSearch) && options.efSearch > 0) {
      await dbQuery("select set_config('hnsw.ef_search', $1, true)", [String(options.efSearch)])
    }
    return dbQuery<T & { distance: number }>(text, values)
  })
}
