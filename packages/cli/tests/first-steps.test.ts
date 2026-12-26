import { afterAll, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { FELLOW_MANIFEST, quickstartCommands } from '@fellowframework/core/manifest'
import { addressHelp, connectionHelp } from '../src/database-address'
import { DEV_SECRET_FILE, isDevelopmentSecret, useDevelopmentSecret } from '../src/dev-secret'

const base = join(import.meta.dir, `.tmp-first-${process.pid}`)
const bin = join(import.meta.dir, '../src/bin.ts')
afterAll(() => rmSync(base, { recursive: true, force: true }))

async function fellow(args: string[], env: Record<string, string | undefined> = {}) {
  const child = Bun.spawn([process.execPath, '--no-env-file', bin, ...args, '--json'], {
    cwd: import.meta.dir,
    stdout: 'pipe',
    stderr: 'pipe',
    env: { ...process.env, FELLOW_NO_LOG: '1', DATABASE_URL: undefined, FELLOW_MIGRATE_DATABASE_URL: undefined, FELLOW_SECRET: undefined, ...env },
  })
  const result = JSON.parse(await new Response(child.stdout).text()) as { data: any; diagnostics: { id: string; severity: string; message: string; suggestion?: string }[] }
  return { exitCode: await child.exited, ...result }
}

/** What a command needs to exist in the new application, or null when it needs nothing. */
function missing(command: string, dir: string, commands: Set<string>): string | null {
  const [first, second, third] = command.split(' ')
  const needs = (file: string) => (existsSync(join(dir, file)) ? null : `${command}: there is no ${file}`)
  if (first === 'cp') return needs(second!)
  if (first === 'docker') return needs('docker-compose.yml')
  if (first === 'bun' && second === 'install') return needs('package.json')
  if (first === 'bun' && second === 'fellow') return commands.has(third!) ? null : `${command}: there is no command ${third}`
  if (first === 'bun' && second === 'run') return JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).scripts[third!] ? null : `${command}: there is no script ${third}`
  return first === 'bun' ? needs(second!) : `${command}: not a command of the first steps`
}

describe('the first steps', () => {
  const TEMPLATES: [string, string | undefined][] = [['saas', undefined], ['saas', 'react'], ['web', undefined], ['web', 'react'], ['module', undefined], ['module', 'react'], ['api', undefined], ['astro', undefined]]

  test('every command of the quickstart exists in the application it is for, and the README and `fellow new` say the same', async () => {
    const commands = new Set(((await fellow(['help'])).data.commands as { name: string }[]).map(({ name }) => name))
    for (const [template, frontend] of TEMPLATES) {
      const name = `first-${template}${frontend ? `-${frontend}` : ''}`
      const dir = join(base, name)
      const quickstart = quickstartCommands(FELLOW_MANIFEST, template, name, frontend).commands
      expect(quickstart[1]).toBe(`cd ${name}`)
      const steps = quickstart.slice(2)
      const created = await fellow(['new', name, '--template', template, ...(frontend ? ['--frontend', frontend] : []), '--workspace', '--dir', dir])
      expect({ name, exitCode: created.exitCode, missing: steps.map((step) => missing(step, dir, commands)).filter(Boolean) }).toEqual({ name, exitCode: 0, missing: [] })
      expect({ name, next: created.data.next.filter((step: string) => step !== 'bun fellow types' && step !== 'bun fellow make:ci') }).toEqual({ name, next: [`cd ${dir}`, ...steps] })
      const readme = readFileSync(join(dir, 'README.md'), 'utf8')
      expect(readme).not.toContain('{{')
      // The Astro site has its own list, and the generators already installed the skills.
      if (template !== 'astro') expect({ name, unsaid: steps.filter((step) => !readme.includes(step)) }).toEqual({ name, unsaid: [] })
      // The files that the instructions of the agents name are there.
      const instructions = ['CLAUDE.md', 'AGENTS.md'].filter((file) => existsSync(join(dir, file))).map((file) => readFileSync(join(dir, file), 'utf8')).join('\n')
      const named = [...instructions.matchAll(/`((?:\.?[\w-]+\/)*\.?[\w-]+(?:\.(?:json|md|ts)|\/))`/g)].map(([, path]) => path!)
      expect({ name, some: named.length > 3, missing: named.filter((path) => !existsSync(join(dir, path))) }).toEqual({ name, some: true, missing: [] })
      // A template with a database says where it comes from; one without does not send anybody to look for it.
      expect({ name, compose: existsSync(join(dir, 'docker-compose.yml')) }).toEqual({ name, compose: steps.includes('bun fellow migrate') })
    }
  }, 120_000)

  test('the database of this computer waits until the roles exist, and its port can be another', async () => {
    const dir = join(base, 'first-saas')
    const { services } = Bun.YAML.parse(readFileSync(join(dir, 'docker-compose.yml'), 'utf8')) as { services: { postgres: { ports: string[]; healthcheck: { test: string[] } } } }
    expect(services.postgres.ports).toEqual(['127.0.0.1:${POSTGRES_PORT:-5432}:5432'])
    // By the socket, PostgreSQL answers while the container is still creating the roles.
    expect(services.postgres.healthcheck.test).toEqual(['CMD', 'pg_isready', '-h', '127.0.0.1', '-U', 'postgres', '-d', 'first-saas'])
    const example = readFileSync(join(dir, '.env.example'), 'utf8')
    expect(example).toMatch(/^# POSTGRES_PORT=/m)
    expect(example).toMatch(/^FELLOW_MIGRATE_DATABASE_URL=postgres:\/\/first-saas_owner:/m)
    expect(example).toMatch(/^FELLOW_SECRET=$/m)
  })

  test('the dashboard that the page promises answers in the new application, for the role that comes with it', async () => {
    const dir = join(base, 'first-saas')
    expect(readFileSync(join(dir, 'app.ts'), 'utf8')).toContain('opsDashboard: true')
    expect(readFileSync(join(dir, 'modules/accounts/module.ts'), 'utf8')).toContain("permissions: ['fellow.ops.view']")
    expect(readFileSync(join(base, 'first-web/app.ts'), 'utf8')).not.toContain('opsDashboard')
  })

  test('a stack says which answers it did not use', async () => {
    const wrong = await fellow(['new', 'wrong-key', '--stack', '{"template":"saas"}', '--workspace', '--dry-run', '--dir', join(base, 'wrong-key')])
    expect(wrong).toMatchObject({ exitCode: 0, diagnostics: [{ id: 'FW-STACK-008', severity: 'warning', message: 'Not an answer, and not used: "template".', suggestion: expect.stringContaining('"saas"') }] })
    const planned = await fellow(['stack', '--fresh', '--answers', '{"kind":"api","databse":"postgres"}', '--defaults'])
    expect(planned.diagnostics.filter(({ id }) => id === 'FW-STACK-008')).toMatchObject([{ message: 'Not an answer, and not used: "databse".', suggestion: expect.stringContaining('database') }])
    // A blueprint has more than the answers, and all of it is known.
    writeFileSync(join(base, 'blueprint.json'), JSON.stringify((await fellow(['stack', '--fresh', '--kind', 'api', '--defaults'])).data.blueprint))
    expect((await fellow(['stack', '--fresh', '--answers', join(base, 'blueprint.json'), '--defaults'])).diagnostics.filter(({ id }) => id === 'FW-STACK-008')).toEqual([])
  })

  test('`fellow migrate` has nothing to do without a database, and still asks for the address where there is one', async () => {
    expect(await fellow(['migrate', '--cwd', join(base, 'first-web-react')])).toMatchObject({ exitCode: 0, data: { applied: [], planned: [], modules: [] } })
    expect(await fellow(['migrate', '--cwd', join(base, 'first-web')])).toMatchObject({ exitCode: 3, diagnostics: [{ id: 'FW-ERR-config.missing' }] })
  })
})

test('the first resource creates its module, and leaves nothing for `fellow check` to accuse', async () => {
  const dir = join(base, 'resource')
  await fellow(['new', 'resource', '--template', 'saas', '--workspace', '--dir', dir])
  const types = join(dir, 'src/fellow.gen.ts')
  const before = readFileSync(types, 'utf8')
  const make = (...args: string[]) => fellow(['make:resource', ...args, '--cwd', dir])
  const actions = (result: { data: { steps: { path: string; action: string }[] } }) => Object.fromEntries(result.data.steps.map(({ path, action }) => [path, action]))
  // The commands that the form of the home page writes.
  const slice = ['records.document', '--fields', 'title:string,summary:text?,status:string']

  const planned = await make(...slice, '--dry-run')
  expect(actions(planned)).toMatchObject({ 'modules/records/module.ts': 'create', 'modules/records/public.ts': 'create', 'src/fellow.gen.ts': 'update' })
  expect({ module: existsSync(join(dir, 'modules/records')), types: readFileSync(types, 'utf8') === before }).toEqual({ module: false, types: true })

  expect(await make(...slice)).toMatchObject({ exitCode: 0, diagnostics: [] })
  const manifest = readFileSync(join(dir, 'modules/records/module.ts'), 'utf8')
  expect(manifest).toContain("description: 'Documents: title, summary, status.'")
  expect(manifest).toContain("'records.document.create': 'Create documents'")
  const written = readFileSync(types, 'utf8')
  expect(written).toContain("'records.documents.create'")
  expect((await fellow(['check', '--strict', '--no-types', '--cwd', dir])).diagnostics).toEqual([])

  // Again: nothing to write. With other fields: a conflict, and the types of the client stay with what is on disk.
  expect(new Set(Object.values(actions(await make(...slice))))).toEqual(new Set(['unchanged']))
  const conflict = await make('records.document', '--fields', 'name:string')
  expect({ exitCode: conflict.exitCode, types: readFileSync(types, 'utf8') === written, step: actions(conflict)['src/fellow.gen.ts'] }).toEqual({ exitCode: 1, types: true, step: undefined })

  // A name that is almost another one is a slip, and not a new module.
  expect(await make('recrods.note', '--fields', 'text:string')).toMatchObject({ exitCode: 2, diagnostics: [{ message: expect.stringContaining('Did you mean "records"?') }] })
  expect(existsSync(join(dir, 'modules/recrods'))).toBe(false)

  // Whoever signs in exists for the test of contracts, or its answer would never be compared.
  expect(readFileSync(join(dir, 'modules/accounts/tests/routes.contracts.test.ts'), 'utf8')).toContain('return { email, password }')
}, 60_000)

test('a generator does not invent a client where there is none', async () => {
  const dir = join(base, 'resource-api')
  await fellow(['new', 'resource-api', '--template', 'api', '--workspace', '--dir', dir])
  const made = await fellow(['make:resource', 'records.document', '--fields', 'title:string', '--cwd', dir])
  expect(made.exitCode).toBe(0)
  expect({ listed: made.data.steps.some(({ path }: { path: string }) => path === 'src/fellow.gen.ts'), there: existsSync(join(dir, 'src')) }).toEqual({ listed: false, there: false })
})

test('the secret of this computer: `fellow dev` makes it once, and production never reads it', () => {
  const root = join(base, 'secret')
  const before = { secret: process.env.FELLOW_SECRET, mode: process.env.NODE_ENV }
  const now = () => process.env.FELLOW_SECRET ?? null
  const forget = () => delete process.env.FELLOW_SECRET
  mkdirSync(root, { recursive: true })
  try {
    forget()
    useDevelopmentSecret(root)
    expect({ made: existsSync(join(root, DEV_SECRET_FILE)), secret: now() }).toEqual({ made: false, secret: null })

    process.env.FELLOW_SECRET = '' // As `.env.example` leaves it.
    useDevelopmentSecret(root, { create: true })
    const secret = now()!
    expect(secret).toMatch(/^[0-9a-f]{64}$/)
    expect(statSync(join(root, DEV_SECRET_FILE)).mode & 0o777).toBe(0o600)
    // Out of git by itself: an application may not ignore `.fellow/`.
    expect(readFileSync(join(root, dirname(DEV_SECRET_FILE), '.gitignore'), 'utf8')).toBe('*\n')
    expect(isDevelopmentSecret(root)).toBe(true)

    forget()
    useDevelopmentSecret(root) // Another command, as `fellow token`, signs with the same.
    expect(now()).toBe(secret)

    forget()
    process.env.NODE_ENV = 'production'
    useDevelopmentSecret(root, { create: true })
    expect(now()).toBeNull()

    process.env.NODE_ENV = before.mode
    process.env.FELLOW_SECRET = 'one that a person wrote, with 32 characters or more'
    useDevelopmentSecret(root, { create: true })
    expect({ secret: now(), ofThisComputer: isDevelopmentSecret(root) }).toEqual({ secret: 'one that a person wrote, with 32 characters or more', ofThisComputer: false })
  } finally {
    process.env.NODE_ENV = before.mode
    if (before.secret === undefined) forget()
    else process.env.FELLOW_SECRET = before.secret
  }
})

test('the help for a database that does not let the application in depends on who answers', () => {
  const root = join(base, 'help')
  mkdirSync(root, { recursive: true })
  const silent = 'Failed to connect to localhost:5432'
  const wrong = 'password authentication failed for user "records"'
  expect(connectionHelp(root, silent)).toBe('Check that PostgreSQL is running and that DATABASE_URL leads to it.')
  expect(connectionHelp(root, wrong)).toBe('Check the user, the password and the database in DATABASE_URL.')
  // A compose file of the application, with nothing about a database, starts none.
  writeFileSync(join(root, 'compose.yaml'), 'services:\n  mail:\n    image: axllent/mailpit\n')
  expect(connectionHelp(root, silent)).not.toContain('docker compose')
  writeFileSync(join(root, 'compose.yaml'), 'services:\n  postgres:\n    image: postgres:19-alpine\n    ports: ["127.0.0.1:${POSTGRES_PORT:-5432}:5432"]\n')
  expect(connectionHelp(root, silent)).toContain('docker compose up -d --wait')
  expect(connectionHelp(root, wrong)).toContain('POSTGRES_PORT')

  // Without an address: a new application has it in the example, until somebody copies it.
  expect(addressHelp(root)).toBe('Set DATABASE_URL in .env.')
  writeFileSync(join(root, '.env.example'), 'DATABASE_URL=\n')
  expect(addressHelp(root)).toBe('Run `cp .env.example .env`, and `docker compose up -d --wait` to start its database.')
  rmSync(join(root, 'compose.yaml'))
  expect(addressHelp(root)).toBe('Run `cp .env.example .env`, and set DATABASE_URL in it.')
  writeFileSync(join(root, '.env'), '')
  expect(addressHelp(root)).toBe('Set DATABASE_URL in .env.')
})
