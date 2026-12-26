#!/usr/bin/env bun
// Follows the quickstart of each template as it is written, in an empty folder, with these sources: what the site, the documentation and
// `fellow_get_quickstart` tell a newcomer to run (ADR 0059). It stops at the first command that ends in error.
//
//   bun scripts/first-steps.ts [template[:frontend] ...]      needs Docker, and the port 5432 free
//
// The packages are the ones of this tree, packed, in place of the ones of npm. Nothing of this computer's environment gets in.
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { FELLOW_MANIFEST, quickstartCommands } from '../packages/core/src/manifest'

const TEMPLATES = ['saas', 'saas:react', 'web', 'web:react', 'module', 'api', 'astro']
const PACKAGES = FELLOW_MANIFEST.packages.map(({ name }) => name)
const root = join(import.meta.dir, '..')
const base = mkdtempSync(join(tmpdir(), 'fellow-first-steps-'))
const env = { HOME: process.env.HOME!, PATH: [dirname(process.execPath), '/usr/local/bin', '/usr/bin', '/bin'].join(':'), TERM: 'xterm' }
const shell = (command: string, cwd: string) => Bun.spawnSync(['bash', '-c', command], { cwd, env, stdout: 'pipe', stderr: 'pipe' })

const packed: Record<string, string> = {}
for (const name of PACKAGES) {
  const { exitCode, stderr } = shell(`bun pm pack --filename ${join(base, `${name.split('/')[1]}.tgz`)}`, join(root, 'packages', name.split('/')[1]!))
  if (exitCode !== 0) throw new Error(`${name} was not packed: ${stderr}`)
  packed[name] = `file:${join(base, `${name.split('/')[1]}.tgz`)}`
}

/** The new application depends on the versions of npm: here, on the packages of this tree. */
function usePacked(folder: string) {
  const file = join(folder, 'package.json')
  const manifest = JSON.parse(readFileSync(file, 'utf8')) as Record<'dependencies' | 'devDependencies' | 'overrides', Record<string, string> | undefined>
  for (const kind of ['dependencies', 'devDependencies'] as const) {
    for (const name of Object.keys(manifest[kind] ?? {})) if (packed[name]) manifest[kind]![name] = packed[name]
  }
  manifest.overrides = { ...manifest.overrides, ...packed }
  writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`)
}

/** What the steps show once: the password of the first person, and the key of the first integration. */
interface Shown {
  password?: string
  key?: string
}

/** Starts the server, opens the first page and enters with what the steps created: the person to the dashboard, the key to the API. */
async function open(command: string, folder: string, { password, key }: Shown): Promise<string | null> {
  const port = 4300 + Math.floor(Math.random() * 500)
  const origin = `http://localhost:${port}`
  const log = join(folder, 'dev.log')
  const server = Bun.spawn(['bash', '-c', `exec ${command} --port ${port}`], { cwd: folder, env, stdout: Bun.file(log), stderr: Bun.file(log) })
  try {
    let page: Response | undefined
    for (let attempt = 0; attempt < 240 && !page; attempt++) page = await fetch(origin).catch(() => Bun.sleep(250).then(() => undefined))
    if (!page) return `nothing answered at ${origin}\n${readFileSync(log, 'utf8').slice(-1500)}`
    // The API has no page at the root.
    if (page.status !== 200 && page.status !== 404) return `the first page answered ${page.status}`
    if (key) {
      const whoami = (headers?: Record<string, string>) => fetch(`${origin}/api/whoami`, { headers })
      const [entered, nobody] = [await whoami({ authorization: `Bearer ${key}` }), await whoami()]
      if (entered.status !== 200 || nobody.status !== 401) return `the first key got ${entered.status}, and no key ${nobody.status}`
    }
    if (!password) return null
    const signIn = await fetch(`${origin}/api/accounts/session`, { method: 'POST', headers: { 'content-type': 'application/json', origin }, body: JSON.stringify({ email: 'you@example.com', password }) })
    if (signIn.status !== 200) return `the first person did not sign in: ${signIn.status} ${await signIn.text()}`
    const cookie = signIn.headers.getSetCookie().map((entry) => entry.split(';')[0]).join('; ')
    const dashboard = await fetch(`${origin}/__fellow/ops`, { headers: { cookie } })
    return dashboard.status === 200 ? null : `the dashboard answered ${dashboard.status}`
  } finally {
    server.kill()
    await server.exited
  }
}

/** The tests of contracts of a new application have what each of its routes needs. */
function unverifiedContracts(output: string): string | null {
  const [line, verified, all] = /^Contracts: (\d+)\/(\d+).*$/m.exec(output) ?? []
  return verified === all ? null : line!
}

/** What the home page and the README do next: a module, and the gate that the CI runs. */
function firstModule(folder: string): string | null {
  for (const command of ['bun fellow make:resource records.document --fields title:string,summary:text?,status:string', 'bun fellow migrate', 'bun fellow check --strict --tests']) {
    const { exitCode, stdout, stderr } = shell(command, folder)
    const unverified = unverifiedContracts(`${stdout}`)
    if (exitCode !== 0 || unverified) return `${command}: ended with ${exitCode}\n${unverified ?? `${stdout}${stderr}`}`
  }
  return null
}

async function follow(entry: string): Promise<string | null> {
  const [template, frontend] = entry.split(':')
  const { commands } = quickstartCommands(FELLOW_MANIFEST, template, `first-${entry.replace(':', '-')}`, frontend)
  let folder = base
  const shown: Shown = {}
  try {
    for (const command of commands) {
      if (command.startsWith('cd ')) {
        folder = join(folder, command.slice(3))
        usePacked(folder)
        continue
      }
      if (command.endsWith(' dev')) {
        const problem = await open(command, folder, shown)
        if (problem) return `${command}: ${problem}`
        continue
      }
      const { exitCode, stdout, stderr } = shell(command.replace('bunx @fellowframework/cli@latest', `bun ${join(root, 'packages/cli/src/bin.ts')}`), folder)
      if (exitCode !== 0) return `${command}: ended with ${exitCode}\n${stdout}${stderr}`
      shown.password ??= /^Password: (\S+)$/m.exec(`${stdout}`)?.[1]
      shown.key ??= /^\s*(flw_live_\S+)$/m.exec(`${stdout}`)?.[1]
      const unverified = unverifiedContracts(`${stdout}`)
      if (unverified) return `${command}: ${unverified}`
    }
    return commands.includes('bun fellow migrate') ? firstModule(folder) : null
  } finally {
    if (folder !== base && existsSync(join(folder, 'docker-compose.yml'))) shell('docker compose down -v', folder)
  }
}

let failed = false
try {
  for (const entry of process.argv.length > 2 ? process.argv.slice(2) : TEMPLATES) {
    const started = performance.now()
    const problem = await follow(entry)
    failed ||= problem !== null
    console.log(`${problem === null ? 'ok  ' : 'fail'} ${entry.padEnd(10)} ${Math.round((performance.now() - started) / 1000)} s${problem === null ? '' : `\n${problem.replace(/^/gm, '     ')}`}`)
  }
} finally {
  rmSync(base, { recursive: true, force: true })
}
process.exit(failed ? 1 : 0)
