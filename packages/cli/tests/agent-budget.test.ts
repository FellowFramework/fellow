import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { estimateTokens, measureAgentFiles, measureMcpTools } from '../src/agent/budget'

const root = join(import.meta.dir, `.tmp-budget-${process.pid}`)
const bin = join(import.meta.dir, '../src/bin.ts')
const records = join(import.meta.dir, '../../../examples/records')

const write = (path: string, text: string) => {
  mkdirSync(dirname(join(root, path)), { recursive: true })
  writeFileSync(join(root, path), text)
}
const agents = 'Run `bun fellow check`.\n'
const claudeRule = '# Always\nEvery route has a test.\n'
const scopedRule = '---\npaths:\n  - "modules/**/migrations/*.sql"\n---\n# SQL\nNever edit an applied migration.\n'
const skill = '---\nname: fellow-feature\ndescription: Add a feature to a module.\n---\n# Steps\nPlan, generate, check, report.\n'
const subagent = '---\nname: fellow-verifier\ndescription: Verify a change in a clean context.\ntools: [Read]\n---\nRun the checks and report.\n'
const alwaysOn = '---\ntrigger: always_on\n---\nBun only.\n'
const decision = '---\ntrigger: model_decision\ndescription: Database work\n---\nUse migrations.\n'
const glob = '---\ntrigger: glob\nglobs: "**/*.vue"\n---\nVue rules.\n'

beforeAll(() => {
  write('AGENTS.md', agents)
  write('CLAUDE.md', '@AGENTS.md\n')
  write('.claude/rules/always.md', claudeRule)
  write('.claude/rules/sql.md', scopedRule)
  write('.claude/skills/fellow-feature/SKILL.md', skill)
  write('.claude/agents/fellow-verifier.md', subagent)
  write('.agents/rules/core.md', alwaysOn)
  write('.agents/rules/database.md', decision)
  write('.agents/rules/vue.md', glob)
})
afterAll(() => rmSync(root, { recursive: true, force: true }))

describe('agent:budget', () => {
  test('counts what each assistant loads always and on demand', () => {
    const [claude, antigravity, codex] = measureAgentFiles(root)
    expect([claude!.assistant, antigravity!.assistant, codex!.assistant]).toEqual(['claude', 'antigravity', 'codex'])

    // CLAUDE.md is measured with its @AGENTS.md include expanded, as Claude Code loads it.
    expect(claude!.parts.find((part) => part.file === 'CLAUDE.md')!.tokens).toBe(estimateTokens(agents))
    expect(claude!.parts.find((part) => part.file === '.claude/rules/always.md')!.load).toBe('always')
    expect(claude!.parts.find((part) => part.file === '.claude/rules/sql.md')!.load).toBe('on-demand')
    const skillParts = claude!.parts.filter((part) => part.kind === 'skill')
    expect(skillParts.map((part) => [part.load, part.tokens])).toEqual([
      ['always', estimateTokens('fellow-feature: Add a feature to a module.')],
      ['on-demand', estimateTokens('# Steps\nPlan, generate, check, report.')],
    ])
    expect(claude!.parts.filter((part) => part.kind === 'subagent').map((part) => part.load)).toEqual(['always', 'on-demand'])
    expect(claude!.alwaysTokens).toBe(claude!.parts.filter((part) => part.load === 'always').reduce((sum, part) => sum + part.tokens, 0))

    const loads = (file: string) => antigravity!.parts.filter((part) => part.file === file).map((part) => part.load)
    expect(loads('.agents/rules/core.md')).toEqual(['always'])
    expect(loads('.agents/rules/database.md')).toEqual(['always', 'on-demand'])
    expect(loads('.agents/rules/vue.md')).toEqual(['on-demand'])
    expect(antigravity!.parts.find((part) => part.file === '.agents/rules/database.md' && part.load === 'always')!.tokens).toBe(estimateTokens('Database work'))

    expect(codex).toMatchObject({ alwaysTokens: estimateTokens(agents), onDemandTokens: 0 })
  })

  test('measures the fellow MCP tools as a client lists them', async () => {
    const mcp = await measureMcpTools(records, bin)
    expect(mcp.error).toBeUndefined()
    expect(mcp.declared).toBe(true)
    expect(mcp.tools).toBeGreaterThan(10)
    expect(mcp.tokens).toBeGreaterThan(mcp.tools * 50)
    expect((await measureMcpTools(root, bin)).declared).toBe(false)
  })

  test('the command answers in JSON and can skip the MCP server', async () => {
    const child = Bun.spawn(['bun', bin, 'agent:budget', '--no-mcp', '--json', '--cwd', root], { stdout: 'pipe', stderr: 'pipe', env: { ...process.env, FELLOW_NO_LOG: '1' } })
    const result = JSON.parse(await new Response(child.stdout).text())
    expect(await child.exited).toBe(0)
    expect(result.data.estimate).toBe('chars/4')
    expect(result.data.mcp).toBeUndefined()
    expect(result.data.assistants.map((entry: { assistant: string }) => entry.assistant)).toEqual(['claude', 'antigravity', 'codex'])
  })
})
