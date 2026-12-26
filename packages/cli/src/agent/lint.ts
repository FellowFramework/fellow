import { existsSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import type { Diagnostic } from '@fellowframework/core'
import { insideOf } from '../runtime'

/** What `bun lint --format json` writes for each file it read. */
interface Linted {
  filePath: string
  messages: { ruleId: string | null; message: string; line?: number }[]
}

/** The project asks for the linter with a `[lint]` section in `bunfig.toml`, which says the rules too. */
export function asksForLint(root: string): boolean {
  const file = join(root, 'bunfig.toml')
  return existsSync(file) && 'lint' in Bun.TOML.parse(readFileSync(file, 'utf8'))
}

/**
 * What `bun lint` says of a project that asks for it. `files` is how many it read, and `null` when nobody asked.
 * A linter that fails, or that finds nothing to read, is reported: it must never look like code without mistakes.
 */
export async function lint(root: string, types: boolean): Promise<{ files: number | null; diagnostics: Diagnostic[] }> {
  const failed = (message: string): Diagnostic => ({ id: 'FW-LINT-002', severity: 'warning', rule: 'linter-ran', file: 'bunfig.toml', message, suggestion: 'Run `bun lint --no-script` to see the failure, and fix `bunfig.toml`.' })
  try {
    if (!asksForLint(root)) return { files: null, diagnostics: [] }
  } catch (cause) {
    return { files: null, diagnostics: [failed(`The file could not be read: ${(cause as Error).message.trim().replace(/\s*\n\s*/g, ' ')}`)] }
  }
  // `--no-script`: a `lint` script of the project may do something else.
  const child = Bun.spawn([process.execPath, 'lint', '--no-script', '--format', 'json', ...(types ? [] : ['--no-type-aware'])], { cwd: root, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' })
  const [stdout, stderr, exitCode] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
  if (exitCode > 1 || !stdout.startsWith('[{')) {
    const said = stderr.trim().split('\n').slice(0, 5).join('\n')
    return { files: 0, diagnostics: [failed(`\`bun lint\` read no file (exit code ${exitCode}).${said ? `\n${said}` : ''}`)] }
  }
  const files = JSON.parse(stdout) as Linted[]
  return {
    files: files.length,
    diagnostics: files.flatMap(({ filePath, messages }) => messages.map(({ ruleId, message, line }) => ({
      id: 'FW-LINT-001',
      severity: 'warning' as const,
      rule: ruleId ?? 'syntax',
      file: insideOf(root, filePath) ?? relative(root, filePath).replaceAll('\\', '/'),
      ...(line && { line }),
      message: message.replace(/\s*\n\s*/g, ' '),
      suggestion: ruleId ? `See \`bun lint --explain ${ruleId}\`.` : undefined,
    }))),
  }
}
