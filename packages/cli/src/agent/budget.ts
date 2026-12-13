import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { FELLOW_VERSION } from '@fellowframework/core'
import { parseFrontmatter } from './layer'
import { MCP_CONFIG_FILE } from './mcp-config'

/**
 * `fellow agent:budget`: what the project puts in front of a coding agent before its first task. Every harness
 * pays for this on every session, so it is the floor of an agent's context cost. Measured, not enforced: the
 * numbers say what to trim; `fellow agent:check` keeps the per-file limits.
 *
 * Tokens are estimated at four characters each, the same estimate `fellow context --pack` budgets with.
 */

export const estimateTokens = (text: string) => Math.ceil(text.length / 4)

export type BudgetKind = 'instructions' | 'rule' | 'skill' | 'subagent'
export type BudgetLoad = 'always' | 'on-demand'

export interface BudgetPart {
  file: string
  kind: BudgetKind
  load: BudgetLoad
  tokens: number
}

export interface AssistantBudget {
  assistant: 'claude' | 'antigravity' | 'codex' | 'qwen'
  /** Loaded at the start of every session (instruction files, always-on rules, skill and subagent descriptions). */
  alwaysTokens: number
  /** Loaded only when a rule matches or a skill or subagent is used. */
  onDemandTokens: number
  parts: BudgetPart[]
}

export interface McpBudget {
  /** `.mcp.json` declares a `fellow` server, so clients that read it load these tools in every session. */
  declared: boolean
  tools: number
  /** Names, descriptions and input/output schemas, as `tools/list` returns them. */
  tokens: number
  error?: string
}

export interface AgentBudget {
  estimate: 'chars/4'
  assistants: AssistantBudget[]
  mcp?: McpBudget
}

const rel = (root: string, file: string) => relative(root, file).split('\\').join('/')
const read = (file: string) => readFileSync(file, 'utf8')

/** Expands `@path` lines (Claude Code) and `@[label](path)` (Gemini/Antigravity), as the assistants do. */
function withIncludes(root: string, file: string, depth = 0): string {
  const text = read(file)
  if (depth >= 3) return text
  return text.replace(/^@(?:\[[^\]]*\]\(([^)\s]+)\)|(\S+))\s*$/gm, (line, linked?: string, bare?: string) => {
    const target = join(dirname(file), (linked ?? bare)!)
    return existsSync(target) && statSync(target).isFile() ? withIncludes(root, target, depth + 1) : line
  })
}

function markdownFiles(dir: string): string[] {
  if (!existsSync(dir) || !statSync(dir).isDirectory()) return []
  return readdirSync(dir)
    .sort()
    .map((entry) => join(dir, entry))
    .filter((full) => statSync(full).isFile() && full.endsWith('.md'))
}

/** Skills (`<dir>/<name>/SKILL.md`): name and description are always visible; the body loads when used. */
function skillParts(root: string, dir: string): BudgetPart[] {
  if (!existsSync(dir) || !statSync(dir).isDirectory()) return []
  return readdirSync(dir)
    .sort()
    .map((name) => join(dir, name, 'SKILL.md'))
    .filter((file) => existsSync(file))
    .flatMap((file) => describedParts(root, file, 'skill'))
}

/** A file whose frontmatter `name` + `description` is always visible and whose body loads on demand. */
function describedParts(root: string, file: string, kind: BudgetKind): BudgetPart[] {
  const text = read(file)
  const fm = parseFrontmatter(text)
  const name = typeof fm?.fields.name === 'string' ? fm.fields.name : ''
  const description = typeof fm?.fields.description === 'string' ? fm.fields.description : ''
  return [
    { file: rel(root, file), kind, load: 'always', tokens: estimateTokens(`${name}: ${description}`) },
    { file: rel(root, file), kind, load: 'on-demand', tokens: estimateTokens(fm?.body ?? text) },
  ]
}

/** Antigravity rules: `always_on` loads always; `model_decision` shows its description; `glob`/`manual` wait. */
function antigravityRuleParts(root: string, dir: string): BudgetPart[] {
  return markdownFiles(dir).flatMap((file): BudgetPart[] => {
    const text = read(file)
    const fm = parseFrontmatter(text)
    const trigger = typeof fm?.fields.trigger === 'string' ? fm.fields.trigger : ''
    const path = rel(root, file)
    if (trigger === 'always_on') return [{ file: path, kind: 'rule', load: 'always', tokens: estimateTokens(text) }]
    if (trigger === 'model_decision') {
      const description = typeof fm?.fields.description === 'string' ? fm.fields.description : ''
      return [
        { file: path, kind: 'rule', load: 'always', tokens: estimateTokens(description) },
        { file: path, kind: 'rule', load: 'on-demand', tokens: estimateTokens(fm?.body ?? text) },
      ]
    }
    return [{ file: path, kind: 'rule', load: 'on-demand', tokens: estimateTokens(text) }]
  })
}

/** Claude Code rules: without `paths:` they load in every session; with it, when a matching file is read. */
function claudeRuleParts(root: string, dir: string): BudgetPart[] {
  return markdownFiles(dir).map((file) => {
    const text = read(file)
    const paths = parseFrontmatter(text)?.fields.paths
    const scoped = Array.isArray(paths) ? paths.length > 0 : typeof paths === 'string' && paths.trim() !== ''
    return { file: rel(root, file), kind: 'rule', load: scoped ? 'on-demand' : 'always', tokens: estimateTokens(text) }
  })
}

function agentFiles(dir: string): string[] {
  if (!existsSync(dir) || !statSync(dir).isDirectory()) return []
  return readdirSync(dir)
    .sort()
    .flatMap((entry) => {
      const full = join(dir, entry)
      if (statSync(full).isDirectory()) return existsSync(join(full, 'agent.md')) ? [join(full, 'agent.md')] : []
      return full.endsWith('.md') ? [full] : []
    })
}

function instructions(root: string, name: string): BudgetPart[] {
  const file = join(root, name)
  return existsSync(file) ? [{ file: name, kind: 'instructions', load: 'always', tokens: estimateTokens(withIncludes(root, file)) }] : []
}

function total(assistant: AssistantBudget['assistant'], parts: BudgetPart[]): AssistantBudget {
  const sum = (load: BudgetLoad) => parts.filter((part) => part.load === load).reduce((acc, part) => acc + part.tokens, 0)
  return { assistant, alwaysTokens: sum('always'), onDemandTokens: sum('on-demand'), parts }
}

/** Measures the instruction files, rules, skills and subagents each assistant present in the project loads. */
export function measureAgentFiles(root: string): AssistantBudget[] {
  const assistants: AssistantBudget[] = []
  const agents = join(root, '.agents')
  const claude = join(root, '.claude')
  if (existsSync(join(root, 'CLAUDE.md')) || existsSync(claude)) {
    assistants.push(
      total('claude', [
        ...instructions(root, 'CLAUDE.md'),
        ...claudeRuleParts(root, join(claude, 'rules')),
        ...skillParts(root, join(claude, 'skills')),
        ...agentFiles(join(claude, 'agents')).flatMap((file) => describedParts(root, file, 'subagent')),
      ]),
    )
  }
  if (existsSync(join(root, 'GEMINI.md')) || existsSync(agents)) {
    assistants.push(
      total('antigravity', [
        ...instructions(root, 'GEMINI.md'),
        ...antigravityRuleParts(root, join(agents, 'rules')),
        ...skillParts(root, join(agents, 'skills')),
        ...agentFiles(join(agents, 'agents')).flatMap((file) => describedParts(root, file, 'subagent')),
      ]),
    )
  }
  if (existsSync(join(root, 'AGENTS.md'))) assistants.push(total('codex', instructions(root, 'AGENTS.md')))
  if (existsSync(join(root, 'QWEN.md'))) assistants.push(total('qwen', instructions(root, 'QWEN.md')))
  return assistants
}

function mcpDeclared(root: string): boolean {
  const file = join(root, MCP_CONFIG_FILE)
  if (!existsSync(file)) return false
  try {
    return Boolean((JSON.parse(read(file)) as { mcpServers?: Record<string, unknown> }).mcpServers?.fellow)
  } catch {
    return false
  }
}

/**
 * Starts `fellow mcp` for this project and asks for `tools/list`, as a client does on connect, so the number is
 * what clients actually receive. Plain JSON-RPC over stdio: no MCP client dependency.
 */
export async function measureMcpTools(root: string, bin: string, timeoutMs = 15_000): Promise<McpBudget> {
  const declared = mcpDeclared(root)
  const child = Bun.spawn(['bun', bin, 'mcp', '--cwd', root], { stdin: 'pipe', stdout: 'pipe', stderr: 'ignore', env: { ...process.env, FELLOW_NO_LOG: '1' } })
  const send = (message: object) => {
    child.stdin.write(`${JSON.stringify(message)}\n`)
    child.stdin.flush()
  }
  const timer = setTimeout(() => child.kill(), timeoutMs)
  try {
    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'fellow-agent-budget', version: FELLOW_VERSION } } })
    const decoder = new TextDecoder()
    let buffer = ''
    for await (const chunk of child.stdout) {
      buffer += decoder.decode(chunk, { stream: true })
      let newline: number
      while ((newline = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, newline).trim()
        buffer = buffer.slice(newline + 1)
        if (!line) continue
        const message = JSON.parse(line) as { id?: number; result?: { tools?: unknown[] }; error?: { message: string } }
        if (message.id === 1) {
          send({ jsonrpc: '2.0', method: 'notifications/initialized' })
          send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })
        } else if (message.id === 2) {
          if (message.error) return { declared, tools: 0, tokens: 0, error: message.error.message }
          const tools = message.result?.tools ?? []
          return { declared, tools: tools.length, tokens: estimateTokens(JSON.stringify(tools)) }
        }
      }
    }
    return { declared, tools: 0, tokens: 0, error: 'fellow mcp exited before listing its tools.' }
  } catch (cause) {
    return { declared, tools: 0, tokens: 0, error: (cause as Error).message }
  } finally {
    clearTimeout(timer)
    child.stdin.end()
    child.kill()
  }
}
