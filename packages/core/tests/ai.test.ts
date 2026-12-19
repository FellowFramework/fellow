import { describe, expect, test } from 'bun:test'
import { FellowError, registerApp, resetApp, z } from '../src'
import { createAiProvider, defineAgent, defineAiTool, openaiCompatibleProvider } from '../src/ai'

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
      expect(response.usage).toEqual({ inputTokens: 12, outputTokens: 4, totalTokens: 16 })
    } finally {
      server.stop(true)
    }
  })
})
