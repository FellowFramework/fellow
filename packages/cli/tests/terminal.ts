import { join } from 'node:path'

const bin = join(import.meta.dir, '../src/bin.ts')

/** Runs a command as a person does: in a terminal, reading each question and answering it. */
export async function inTerminal(cwd: string, env: Record<string, string | undefined>, answer: 'y' | 'n', ...args: string[]) {
  let screen = ''
  const child = Bun.spawn(['bun', bin, ...args, '--cwd', cwd], {
    env: { ...env, TERM: 'xterm' },
    terminal: {
      cols: 200,
      rows: 60,
      data(terminal, chunk) {
        const text = new TextDecoder().decode(chunk)
        screen += text
        if (text.includes('[y/N]: ')) terminal.write(`${answer}\n`)
      },
    },
  })
  const exitCode = await child.exited
  child.terminal?.close()
  return { exitCode, screen: Bun.stripANSI(screen).replaceAll('\r', '') }
}

/** Runs a command as an agent or a script does: nobody to ask. */
export async function withoutTerminal(cwd: string, env: Record<string, string | undefined>, ...args: string[]) {
  const child = Bun.spawn(['bun', bin, ...args, '--json', '--cwd', cwd], { stdout: 'pipe', stderr: 'pipe', env })
  const stdout = await new Response(child.stdout).text()
  return { exitCode: await child.exited, result: JSON.parse(stdout) as { ok: boolean; data: any; diagnostics: { id: string; severity: string; file?: string; message: string; suggestion?: string }[] } }
}
