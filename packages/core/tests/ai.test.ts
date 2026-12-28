import { describe, expect, test } from 'bun:test'
import { FellowError, configureCache, defineQuota, defineRoute, executeRoute, memoryStore, quotaUsage, registerApp, resetApp, runAsTenant, z } from '../src'
import { toJsonSchema } from '../src/validation'
import { AiRunError, buildVectorSearchSql, createAiProvider, defineAgent, defineAiTool, openaiCompatibleProvider, toSseResponse, type AiStreamEvent } from '../src/ai'

describe('@fellowframework/core/ai', () => {
  test('fails over on 429/5xx provider errors and never retries 400 errors', async () => {
    const calls: string[] = []
    const primary = createAiProvider({
      name: 'primary',
      model: 'm1',
      async generate() {
        calls.push('primary')
        throw new FellowError('ai.rate_limited', 'Too many requests', { status: 429 })
      },
    })
    const backup = createAiProvider({
      name: 'backup',
      model: 'm2',
      async generate() {
        calls.push('backup')
        return { text: 'ok from backup', usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } }
      },
    })
    const agent = defineAgent({ id: 'support', provider: [primary, backup] })
    const result = await agent.run('hello')
    expect(calls).toEqual(['primary', 'backup'])
    expect(result.status).toBe('completed')
    expect(result.text).toBe('ok from backup')
    expect(result.provider).toBe('backup')
    expect(result.usage.totalTokens).toBe(15)

    const badCalls: string[] = []
    const bad = createAiProvider({
      name: 'bad',
      model: 'm1',
      async generate() {
        badCalls.push('bad')
        throw new FellowError('ai.bad_request', 'Invalid prompt', { status: 400 })
      },
    })
    const noRetry = defineAgent({ id: 'bad-agent', provider: [bad, backup] })
    await expect(noRetry.run('x')).rejects.toMatchObject({ status: 400 })
    expect(badCalls).toEqual(['bad'])
  })

  test('a run that is cancelled ends its request, and calls no other provider, step or tool', async () => {
    const calls: string[] = []
    const provider = (name: string, generate: (request: { signal?: AbortSignal }) => Promise<{ text: string; toolCalls?: { id: string; name: string; arguments: Record<string, unknown> }[] }>) => ({
      name,
      model: 'm',
      generate: (request: { signal?: AbortSignal }) => {
        calls.push(name)
        return generate(request)
      },
    })
    const waits = ({ signal }: { signal?: AbortSignal }) => new Promise<never>((_, reject) => signal!.addEventListener('abort', () => reject(signal!.reason)))
    const cancelled = async (agent: ReturnType<typeof defineAgent>, after: (cancel: () => void) => void) => {
      const controller = new AbortController()
      const run = agent.run('Hello', { signal: controller.signal, onAudit: () => {} })
      after(() => controller.abort())
      return run.then(() => null, (cause) => ({ code: cause.code, status: cause.status }))
    }

    const waiting = defineAgent({ id: 'test.cancel', provider: [provider('first', waits), provider('second', async () => ({ text: 'too late' }))] })
    expect(await cancelled(waiting, (cancel) => setTimeout(cancel, 10))).toEqual({ code: 'ai.aborted', status: 499 })
    expect(calls).toEqual(['first'])

    let ran = 0
    let cancelNow = () => {}
    const tool = defineAiTool({ name: 'test_count', description: 'Counts.', input: z.object({}), execute: () => { ran++; cancelNow(); return {} } })
    const loops = defineAgent({ id: 'test.cancel_tools', tools: [tool], provider: [provider('asks', async () => ({ text: '', toolCalls: [{ id: '1', name: 'test_count', arguments: {} }, { id: '2', name: 'test_count', arguments: {} }] }))] })
    calls.length = 0
    expect(await cancelled(loops, (cancel) => (cancelNow = cancel))).toEqual({ code: 'ai.aborted', status: 499 })
    expect({ ran, calls }).toEqual({ ran: 1, calls: ['asks'] })

    // The time limit of a provider still holds when the caller gives a signal.
    const slow = defineAgent({ id: 'test.slow', timeoutMs: 20, provider: [provider('slow', waits), provider('fast', async () => ({ text: 'here' }))] })
    expect((await slow.run('Hello', { signal: new AbortController().signal, onAudit: () => {} })).text).toBe('here')
  })

  test('enforces per-tenant token quota before invoking the LLM', async () => {
    let llmCalled = false
    const provider = createAiProvider({
      name: 'p',
      model: 'm',
      async generate() {
        llmCalled = true
        return { text: 'should not happen' }
      },
    })
    const agent = defineAgent({ id: 'quota-agent', provider, quota: { limit: 10, period: 'day' } })
    await expect(
      agent.run('hello world', {
        tenantId: 'tenant-1',
        quotaCheck() {
          throw new FellowError('quota.exceeded', 'Token budget exhausted.', { status: 429 })
        },
      }),
    ).rejects.toMatchObject({ code: 'quota.exceeded', status: 429 })
    expect(llmCalled).toBe(false)
  })

  test('checks tool permissions, pauses destructive tools for approval, and redacts audit data', async () => {
    let executed = false
    const deleteTool = defineAiTool({
      name: 'records.delete',
      description: 'Deletes a record permanently',
      input: z.object({ id: z.string(), secretToken: z.string().optional() }),
      permission: 'records.delete',
      requiresApproval: true,
      async execute() {
        executed = true
        return { deleted: true }
      },
    })

    let step = 0
    const provider = createAiProvider({
      name: 'mock',
      model: 'm',
      async generate() {
        step++
        if (step === 1) {
          return {
            text: '',
            toolCalls: [{ id: 'c1', name: 'records.delete', arguments: { id: 'doc-1', secretToken: 'super-secret' } }],
          }
        }
        return { text: 'Deleted doc-1' }
      },
    })

    const audited: { action: string; outcome: string; data: Record<string, unknown> }[] = []
    registerApp({ redactKeys: ['secretToken'] })
    try {
      const agent = defineAgent({ id: 'ops-agent', provider, tools: [deleteTool] })

      // 1. Missing permission is denied immediately.
      await expect(
        agent.run('delete doc-1', {
          tenantId: 't1',
          identity: { subject: 'u1', tenantId: 't1', permissions: ['records.read'] },
          onAudit: (e) => {
            audited.push(e)
          },
        }),
      ).rejects.toMatchObject({ status: 403 })
      expect(executed).toBe(false)

      // 2. With permission but no approval, agent pauses at awaiting-approval and redacts secretToken.
      step = 0
      const paused = await agent.run('delete doc-1', {
        tenantId: 't1',
        identity: { subject: 'u1', tenantId: 't1', permissions: ['records.delete'] },
        onAudit: (e) => {
          audited.push(e)
        },
      })
      expect(paused.status).toBe('awaiting-approval')
      expect(paused.pendingApproval?.tool).toBe('records.delete')
      expect(paused.pendingApproval?.arguments.secretToken).toBe('[redacted]')
      expect(executed).toBe(false)

      // 3. Explicit approval allows execution and completes the run.
      step = 0
      const done = await agent.run('delete doc-1', {
        tenantId: 't1',
        identity: { subject: 'u1', tenantId: 't1', permissions: ['records.delete'] },
        approvedTools: ['records.delete'],
        onAudit: (e) => {
          audited.push(e)
        },
      })
      expect(done.status).toBe('completed')
      expect(done.text).toBe('Deleted doc-1')
      expect(executed).toBe(true)
      expect(audited.some((e) => e.action === 'ai.tool' && e.outcome === 'success' && (e.data.arguments as Record<string, unknown>).secretToken === '[redacted]')).toBe(true)
      expect(audited.some((e) => e.action === 'ai.run' && typeof (e.data.usage as Record<string, unknown> | undefined)?.totalTokens === 'number')).toBe(true)
    } finally {
      resetApp()
    }
  })

  test('openaiCompatibleProvider calls /chat/completions and parses usage and tool calls', async () => {
    const server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch() {
        return Response.json({
          choices: [{ message: { content: 'hi there', tool_calls: [] } }],
          usage: { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16 },
        })
      },
    })
    try {
      const provider = openaiCompatibleProvider({
        name: 'local-openai',
        baseUrl: `http://127.0.0.1:${server.port}/v1`,
        apiKey: 'test-key',
        model: 'gpt-test',
      })
      const response = await provider.generate({ messages: [{ role: 'user', content: 'hi' }], tools: [] })
      expect(response.text).toBe('hi there')
      expect(response.usage).toEqual({ inputTokens: 12, outputTokens: 4, totalTokens: 16, raw: { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16 } })
    } finally {
      server.stop(true)
    }
  })

  test('openaiCompatibleProvider sends the other fields the provider takes, and never in place of the conversation', async () => {
    const bodies: Record<string, unknown>[] = []
    const server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      async fetch(request) {
        const body = (await request.json()) as Record<string, unknown>
        bodies.push(body)
        return body.stream
          ? new Response('data: {"choices":[{"delta":{"content":"hi"}}]}\n\ndata: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } })
          : Response.json({ choices: [{ message: { content: 'hi' } }] })
      },
    })
    try {
      const provider = openaiCompatibleProvider({
        baseUrl: `http://127.0.0.1:${server.port}/v1`,
        model: 'small',
        body: { max_tokens: 800, response_format: { type: 'json_object' }, model: 'another', messages: [], stream: true, tools: [{}] },
      })
      const messages = [{ role: 'user' as const, content: 'hi' }]
      await provider.generate({ messages, tools: [] })
      for await (const _ of provider.stream!({ messages, tools: [] })) void _
      for (const body of bodies) expect(body).toMatchObject({ model: 'small', messages, max_tokens: 800, response_format: { type: 'json_object' } })
      expect(bodies.map(({ stream, tools }) => [stream, tools])).toEqual([[undefined, undefined], [true, undefined]])
    } finally {
      server.stop(true)
    }
  })

  test('forwards tool JSON Schema, fails over on 404, preserves cost/partial usage, blocks approval replay and parses structured output', async () => {
    configureCache(memoryStore())
    // 1. Verify real Zod JSON Schema is sent to /chat/completions and cost/raw usage are preserved.
    let capturedBody: Record<string, unknown> | null = null
    const server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      async fetch(req) {
        capturedBody = (await req.json()) as Record<string, unknown>
        return Response.json({
          choices: [{ message: { content: '```json\n{"summary":"ok"}\n```', tool_calls: [] } }],
          usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30, cost: 0.0025 },
        })
      },
    })
    try {
      const lookup = defineAiTool({
        name: 'docs.lookup',
        description: 'Look up a document',
        input: z.object({ docId: z.string() }),
        execute: async ({ docId }) => ({ docId }),
      })
      const httpAgent = defineAgent({
        id: 'schema-agent',
        provider: openaiCompatibleProvider({ name: 'openrouter', baseUrl: `http://127.0.0.1:${server.port}/v1`, model: 'test-model' }),
        tools: [lookup],
      })
      const res = await httpAgent.run('summarize', { output: z.object({ summary: z.string() }) })
      const toolsSent = (capturedBody!.tools as { function: { name: string; parameters: { properties: Record<string, unknown> } } }[])
      expect(toolsSent[0]!.function.name).toBe('docs.lookup')
      expect(toolsSent[0]!.function.parameters.properties).toHaveProperty('docId')
      expect(res.data).toEqual({ summary: 'ok' })
      expect(res.usage.cost).toBeCloseTo(0.0025)
      expect(res.usage.raw?.cost).toBeCloseTo(0.0025)
    } finally {
      server.stop(true)
    }

    // 2. Failover on HTTP 404 (unavailable model) unless disabled.
    const calls404: string[] = []
    const missingModel = createAiProvider({
      name: 'missing',
      model: 'gone',
      async generate() {
        calls404.push('missing')
        throw new FellowError('ai.provider_error', 'Model not found', { status: 404 })
      },
    })
    const fallback = createAiProvider({
      name: 'fallback',
      model: 'live',
      async generate() {
        calls404.push('fallback')
        return { text: 'recovered', usage: { inputTokens: 3, outputTokens: 2, totalTokens: 5, cost: 0.001 } }
      },
    })
    const recovered = await defineAgent({ id: 'fo404', provider: [missingModel, fallback] }).run('hi')
    expect(calls404).toEqual(['missing', 'fallback'])
    expect(recovered.text).toBe('recovered')

    calls404.length = 0
    await expect(
      defineAgent({ id: 'no-fo404', provider: [missingModel, fallback], failoverOnNotFound: false }).run('hi'),
    ).rejects.toMatchObject({ status: 404 })
    expect(calls404).toEqual(['missing'])

    // 3. Partial usage is preserved on AiRunError when a later step fails.
    let stepNum = 0
    const partialFail = createAiProvider({
      name: 'partial',
      model: 'm',
      async generate() {
        stepNum++
        if (stepNum === 1) {
          return {
            toolCalls: [{ id: 't1', name: 'docs.noop', arguments: {} }],
            usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15, cost: 0.004 },
          }
        }
        throw new FellowError('ai.provider_error', 'boom', { status: 500 })
      },
    })
    const noopTool = defineAiTool({ name: 'docs.noop', description: 'noop', input: z.object({}), execute: async () => ({ ok: true }) })
    let caught: unknown
    try {
      await defineAgent({ id: 'partial-agent', provider: partialFail, tools: [noopTool] }).run('go')
    } catch (err) {
      caught = err
    }
    expect(caught).toBeInstanceOf(AiRunError)
    expect((caught as AiRunError).usage.totalTokens).toBe(15)
    expect((caught as AiRunError).usage.cost).toBeCloseTo(0.004)
    expect((caught as AiRunError).steps).toBe(2)

    // 4. Concurrent/replayed approval cannot execute the same destructive tool twice.
    let runs = 0
    const destroy = defineAiTool({
      name: 'docs.destroy',
      description: 'destroy',
      input: z.object({ id: z.string() }),
      requiresApproval: true,
      async execute() {
        runs++
        return { ok: true }
      },
    })
    const destroyProvider = createAiProvider({
      name: 'p',
      model: 'm',
      async generate(req) {
        if (req.messages.some((m) => m.role === 'tool')) return { text: 'done' }
        return { toolCalls: [{ id: 'd1', name: 'docs.destroy', arguments: { id: 'doc-99' } }] }
      },
    })
    const guardAgent = defineAgent({ id: 'replay-agent', provider: destroyProvider, tools: [destroy] })
    const first = await guardAgent.run('go', { tenantId: 't-replay', approvedTools: ['docs.destroy'] })
    expect(first.status).toBe('completed')
    expect(runs).toBe(1)
    await expect(guardAgent.run('go', { tenantId: 't-replay', approvedTools: ['docs.destroy'] })).rejects.toMatchObject({
      code: 'ai.approval_already_used',
      status: 409,
    })
    expect(runs).toBe(1)
  })

  test('streams SSE deltas with usage.cost, pre-token failover, and toSseResponse abort cleanup', async () => {
    const encoder = new TextEncoder()
    const streamServer = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch() {
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"Hel"}}]}\n\n'))
            controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"lo!"}}]}\n\n'))
            controller.enqueue(encoder.encode('data: {"choices":[],"usage":{"prompt_tokens":8,"completion_tokens":3,"total_tokens":11,"cost":0.0012}}\n\n'))
            controller.enqueue(encoder.encode('data: [DONE]\n\n'))
            controller.close()
          },
        })
        return new Response(body, { headers: { 'content-type': 'text/event-stream' } })
      },
    })
    try {
      const failing = createAiProvider({
        name: 'down',
        model: 'old',
        async generate() {
          throw new FellowError('ai.provider_error', 'Unavailable', { status: 404 })
        },
      })
      const live = openaiCompatibleProvider({
        name: 'stream-live',
        baseUrl: `http://127.0.0.1:${streamServer.port}/v1`,
        model: 'fast',
      })
      const agent = defineAgent({ id: 'stream-agent', provider: [failing, live] })
      const events: AiStreamEvent[] = []
      for await (const event of agent.stream('say hi')) events.push(event)
      expect(events.filter((e) => e.type === 'delta').map((e) => e.text).join('')).toBe('Hello!')
      const done = events.find((e) => e.type === 'done')
      expect(done?.provider).toBe('stream-live')
      expect(done?.usage?.totalTokens).toBe(11)
      expect(done?.usage?.cost).toBeCloseTo(0.0012)

      const abortController = new AbortController()
      const sse = toSseResponse(agent.stream('hi', { signal: abortController.signal }), new Request('http://test/ai/stream'), {
        heartbeatMs: 60_000,
        abortController,
      })
      expect(sse.headers.get('content-type')).toContain('text/event-stream')
      expect(sse.headers.get('cache-control')).toContain('no-cache')
      expect(sse.headers.get('x-accel-buffering')).toBe('no')
      const bodyText = await sse.text()
      expect(bodyText).toContain('"type":"delta"')
      expect(bodyText).toContain('"type":"done"')
    } finally {
      streamServer.stop(true)
    }
  })

  test('a route streams an agent to the client while it answers, after the pipeline checks', async () => {
    let release = () => {}
    const gate = new Promise<void>((resolve) => (release = resolve))
    const agent = defineAgent({
      id: 'notes-assistant',
      provider: createAiProvider({
        name: 'p',
        model: 'm',
        generate: async () => ({ text: '' }),
        async *stream() {
          yield { type: 'delta', text: 'first' }
          await gate
          yield { type: 'delta', text: 'second' }
        },
      }),
    })
    const { contract } = defineRoute({
      id: 'notes.assistant.stream',
      method: 'POST',
      path: '/api/assistant',
      input: { body: z.object({ prompt: z.string().min(1) }) },
      output: z.instanceof(Response),
      contentType: 'text/event-stream',
      access: 'public',
      tenant: 'none',
      handler: ({ input, request }) => {
        const abortController = new AbortController()
        return toSseResponse(agent.stream(input.body.prompt, { signal: abortController.signal }), request, { abortController })
      },
    })
    const server = Bun.serve({ port: 0, fetch: (request) => executeRoute(contract, request, { identity: null }) })
    try {
      const post = (prompt: string) => fetch(server.url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ prompt }) })
      expect((await post('')).status).toBe(422)
      const response = await post('hi')
      expect([response.status, response.headers.get('content-type')]).toEqual([200, expect.stringContaining('text/event-stream')])
      const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader()
      let received = ''
      while (!received.includes('first')) received += (await reader.read()).value
      // The first piece arrived while the model was still answering.
      expect(received).not.toContain('second')
      release()
      for (let part = await reader.read(); !part.done; part = await reader.read()) received += part.value
      expect(received).toContain('second')
      expect(received).toContain('"type":"done"')
    } finally {
      release()
      server.stop(true)
    }
    expect(() => toJsonSchema(contract.output)).not.toThrow()
  })

  test('the audit entry has the length of the prompt, and its beginning only when asked', async () => {
    const provider = createAiProvider({ name: 'p', model: 'm', generate: async () => ({ text: 'ok' }) })
    const entries: Record<string, unknown>[] = []
    const run = (auditPrompt?: boolean) => defineAgent({ id: 'a', provider, auditPrompt }).run('my neighbour is ill', { onAudit: ({ data }) => void entries.push(data) })
    await run()
    await run(true)
    expect(entries[0]).toMatchObject({ promptChars: 19 })
    expect(JSON.stringify(entries[0])).not.toContain('neighbour')
    expect(entries[1]).toMatchObject({ promptChars: 19, promptPreview: 'my neighbour is ill' })
  })

  test.skipIf(!process.env.DATABASE_URL)('the quota is charged what the run spent: answers, tool rounds, failures and interrupted streams', async () => {
    const tenantId = crypto.randomUUID()
    const suffix = crypto.randomUUID().slice(0, 8)
    const tool = defineAiTool({ name: 'notes.count', description: 'Counts', input: z.object({}), execute: async () => ({ count: 1 }) })
    const answers = [
      { text: '', toolCalls: [{ id: '1', name: 'notes.count', arguments: {} }], usage: { inputTokens: 40, outputTokens: 10, totalTokens: 50 } },
      { text: 'done', usage: { inputTokens: 60, outputTokens: 20, totalTokens: 80 } },
    ]
    let step = 0
    const agentWith = (id: string, provider: Parameters<typeof createAiProvider>[0], limit = 1000) => defineAgent({ id: `${id}-${suffix}`, provider, tools: [tool], quota: { limit, period: 'day' } })
    const used = (id: string) => runAsTenant(tenantId, async () => (await quotaUsage(defineQuota({ name: `ai.tokens.${id}-${suffix}`, description: '', limit: 1000, period: 'day' }))).used)

    const rounds = agentWith('rounds', { name: 'p', model: 'm', generate: async () => answers[step++]! }, 100)
    await rounds.run('hello', { tenantId })
    expect(await used('rounds')).toBe(130) // past the limit of 100: the answer was already paid for
    await expect(rounds.run('hello', { tenantId })).rejects.toMatchObject({ code: 'quota.exceeded', status: 429 })
    expect([step, await used('rounds')]).toEqual([2, 130])

    step = 0
    const failing = agentWith('failing', { name: 'p', model: 'm', generate: async () => (step++ === 0 ? answers[0]! : Promise.reject(new FellowError('ai.bad', 'bad', { status: 400 }))) })
    await expect(failing.run('hello', { tenantId })).rejects.toMatchObject({ code: 'ai.bad' })
    expect(await used('failing')).toBe(50)

    const streaming = agentWith('streaming', {
      name: 'p',
      model: 'm',
      generate: async () => ({ text: '' }),
      async *stream() {
        yield { type: 'delta', text: 'x'.repeat(400) }
        yield { type: 'delta', text: 'never read' }
      },
    })
    for await (const event of streaming.stream('hello', { tenantId })) if (event.type === 'delta') break
    expect(await used('streaming')).toBe(102) // 2 estimated for "hello", 100 for what was emitted
  })

  test('binds human approvals to live witness state to prevent TOCTOU races', async () => {
    configureCache(memoryStore())
    let row = { id: 'doc-1', status: 'draft', updatedAt: '2026-12-28T00:00:00Z' }
    let executed = 0
    let seenStateDigest: string | undefined

    const archive = defineAiTool({
      name: 'docs.archive_cas',
      description: 'Archive a document only if unchanged since approval',
      input: z.object({ id: z.string() }),
      requiresApproval: true,
      async witness() {
        return row
      },
      async execute(_input, ctx) {
        executed++
        seenStateDigest = ctx.stateDigest
        return { archived: true }
      },
    })

    let step = 0
    const provider = createAiProvider({
      name: 'mock',
      model: 'm',
      async generate() {
        step++
        if (step === 1) {
          return { text: '', toolCalls: [{ id: 'c1', name: 'docs.archive_cas', arguments: { id: 'doc-1' } }] }
        }
        return { text: 'Archived' }
      },
    })
    const agent = defineAgent({ id: 'cas-agent', provider, tools: [archive] })

    // 1. `approvedTools` alone does not bypass a tool declaring `witness`.
    step = 0
    const paused = await agent.run('archive', { tenantId: 't1', approvedTools: ['docs.archive_cas'], onAudit: () => {} })
    expect(paused.status).toBe('awaiting-approval')
    expect(paused.pendingApproval?.stateDigest).toBeDefined()
    expect(paused.pendingApproval?.digest).toBeDefined()
    expect(executed).toBe(0)

    // 2. Canonical key ordering produces the exact same stateDigest and digest.
    row = { updatedAt: '2026-12-28T00:00:00Z', status: 'draft', id: 'doc-1' } as typeof row
    step = 0
    const samePause = await agent.run('archive', { tenantId: 't1', onAudit: () => {} })
    expect(samePause.pendingApproval?.stateDigest).toBe(paused.pendingApproval?.stateDigest)
    expect(samePause.pendingApproval?.digest).toBe(paused.pendingApproval?.digest)

    // 3. Stale digest rejected with 409 ai.approval_state_changed when state drifted.
    row = { id: 'doc-1', status: 'published', updatedAt: '2026-12-28T00:05:00Z' }
    step = 0
    await expect(
      agent.run('archive', {
        tenantId: 't1',
        approvedTools: ['docs.archive_cas'],
        approvedDigests: [paused.pendingApproval!.digest],
        onAudit: () => {},
      }),
    ).rejects.toMatchObject({ code: 'ai.approval_state_changed', status: 409 })
    expect(executed).toBe(0)

    // 4. Interactive onApproval re-reads witness and aborts with 409 if mutated while waiting.
    step = 0
    await expect(
      agent.run('archive', {
        tenantId: 't1',
        async onApproval() {
          row = { id: 'doc-1', status: 'locked', updatedAt: '2026-12-28T00:06:00Z' }
          return true
        },
        onAudit: () => {},
      }),
    ).rejects.toMatchObject({ code: 'ai.approval_state_changed', status: 409 })
    expect(executed).toBe(0)

    // 5. Fresh matching digest allows execution and passes stateDigest to execute().
    step = 0
    const fresh = await agent.run('archive', { tenantId: 't1', onAudit: () => {} })
    step = 0
    const done = await agent.run('archive', {
      tenantId: 't1',
      approvedDigests: [fresh.pendingApproval!.digest],
      onAudit: () => {},
    })
    expect(done.status).toBe('completed')
    expect(executed).toBe(1)
    expect(seenStateDigest).toBe(fresh.pendingApproval?.stateDigest)
  })

  test('buildVectorSearchSql validates identifiers and adds outer ORDER BY distance (pgvector#1089)', () => {
    const built = buildVectorSearchSql({
      table: 'docs_chunks',
      column: 'embedding',
      queryVector: [0.1, 0.2, 0.3],
      select: ['id', 'title'],
      limit: 5,
    })
    expect(built.values).toEqual(['[0.1,0.2,0.3]', 5])
    expect(built.text).toContain('as _fellow_vec')
    expect(built.text.trim().endsWith('order by distance asc')).toBe(true)
    expect(() => buildVectorSearchSql({ table: 'bad; drop table x', column: 'v', queryVector: [1], select: ['id'] })).toThrow()
    expect(() => buildVectorSearchSql({ table: 't', column: 'v', queryVector: [NaN], select: ['id'] })).toThrow()
  })
})
