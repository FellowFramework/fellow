// Loaded before a content mapper of TypeScript 7.1 (`@vue/content-mapper`, `@astrojs/ts-content-mapper`) when Bun runs it.
//
// The synchronous API of TypeScript reads and writes the pipes of its compiler by their descriptors, and takes them from
// `child.stdout._handle.fd`, which Node.js has and Bun does not. A named pipe is a file: the compiler gets one end of
// each, and the descriptors of the other ends are ours. Every other process a mapper starts is left as it is.
import childProcess, { type ChildProcess, type SpawnOptions } from 'node:child_process'
import { closeSync, mkdtempSync, openSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const spawn = childProcess.spawn as (file: string, args: readonly string[], options: SpawnOptions) => ChildProcess

/** What the API uses of a stream: its descriptor, and closing it. */
function end(fd: number) {
  let open = true
  const destroy = () => {
    if (open) closeSync(fd)
    open = false
  }
  return { _handle: { fd, setBlocking() {} }, pause() {}, unref() {}, destroy }
}

function spawnWithDescriptors(file: string, args: readonly string[], options: SpawnOptions): ChildProcess {
  const stdio = options?.stdio
  if (!Array.isArray(args) || !args.includes('--api') || !Array.isArray(stdio) || stdio[0] !== 'pipe' || stdio[1] !== 'pipe') return spawn(file, args, options)
  const folder = mkdtempSync(join(tmpdir(), 'fellow-types-'))
  try {
    const [input, output] = [join(folder, 'in'), join(folder, 'out')]
    const made = childProcess.spawnSync('mkfifo', ['-m', '600', input, output])
    if (made.status !== 0) throw new Error(`mkfifo failed: ${made.error?.message ?? String(made.stderr).trim()}`)
    // One end of a named pipe waits for the other to be opened, except when the same descriptor is both.
    const both = [openSync(input, 'r+'), openSync(output, 'r+')]
    const [write, read] = [openSync(input, 'w'), openSync(output, 'r')]
    const theirs = [openSync(input, 'r'), openSync(output, 'w')]
    const child = spawn(file, args, { ...options, stdio: [theirs[0], theirs[1], stdio[2]] })
    // With only the compiler on the other side, its end is an end of file, and not a wait for ever.
    for (const fd of [...both, ...theirs]) closeSync(fd)
    Object.defineProperty(child, 'stdin', { value: end(write) })
    Object.defineProperty(child, 'stdout', { value: end(read) })
    return child
  } finally {
    rmSync(folder, { recursive: true, force: true })
  }
}

childProcess.spawn = spawnWithDescriptors as typeof childProcess.spawn
