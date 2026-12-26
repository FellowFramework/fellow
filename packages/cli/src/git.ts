/** What git answers, or `null` where it is not installed: the image of Bun, for one, does not have it. */
export function git(root: string, args: string[], stdin = ''): { exitCode: number; stdout: string } | null {
  if (!Bun.which('git')) return null
  const { exitCode, stdout } = Bun.spawnSync(['git', ...args], { cwd: root, stdin: Buffer.from(stdin), stdout: 'pipe', stderr: 'ignore' })
  return { exitCode: exitCode ?? 1, stdout: stdout.toString() }
}
