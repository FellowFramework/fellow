import { afterAll, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { Diagnostic } from '@fellowframework/core'

const bin = join(import.meta.dir, '..', 'src', 'bin.ts')
// Outside this repository: GitHub reads the workflows at the top of one.
const base = mkdtempSync(join(tmpdir(), 'fellow-ci-'))
afterAll(() => rmSync(base, { recursive: true, force: true }))

const SQL = 'modules/notes/migrations/0001_start.sql'
const project = (name: string, files: Record<string, string> = {}) => {
  const root = join(base, name)
  for (const [file, text] of Object.entries({ 'package.json': '{ "name": "notes" }', [SQL]: 'create table notes (id uuid primary key);\n', ...files })) {
    mkdirSync(dirname(join(root, file)), { recursive: true })
    writeFileSync(join(root, file), text)
  }
  return root
}
async function makeCi(root: string, ...args: string[]) {
  const child = Bun.spawn([process.execPath, bin, 'make:ci', ...args, '--json', '--cwd', root], { stdout: 'pipe', stderr: 'pipe', env: { ...process.env, FELLOW_NO_LOG: '1' } })
  const { data, diagnostics } = JSON.parse(await new Response(child.stdout).text()) as { data: { steps: { path: string; action: string }[] } | null; diagnostics: Diagnostic[] }
  return { exitCode: await child.exited, steps: data?.steps?.map(({ path, action }) => `${action} ${path}`), diagnostics }
}
type Workflow = { name: string; defaults?: { run: { 'working-directory': string } }; jobs: { check: { services: { postgres: { image: string } }; env: { DATABASE_URL: string }; steps: { run?: string; env?: Record<string, string> }[] } } }
const workflow = (path: string) => Bun.YAML.parse(readFileSync(path, 'utf8')) as Workflow
const commands = ({ jobs }: Workflow) => jobs.check.steps.map(({ run }) => run ?? '').join('\n')

test('the workflow has the image and the extensions that the migrations ask for', async () => {
  const of = async (name: string, sql: string) => {
    const root = project(name, { [SQL]: sql })
    const { exitCode, diagnostics } = await makeCi(root)
    const written = workflow(join(root, '.github/workflows/ci.yml'))
    return { exitCode, said: diagnostics.map(({ id }) => id), image: written.jobs.check.services.postgres.image, extensions: [...commands(written).matchAll(/create extension if not exists "([^"]+)"/g)].map(([, extension]) => extension), installs: /postgresql-19-\S+(?=')/.exec(commands(written))?.[0] }
  }
  expect(await of('plain', 'create table notes (id uuid);')).toEqual({ exitCode: 0, said: [], image: 'postgres:19-alpine', extensions: [], installs: undefined })
  expect(await of('hyphen', 'create extension if not exists "uuid-ossp";\ncreate extension pg_trgm;')).toEqual({ exitCode: 0, said: [], image: 'postgres:19-alpine', extensions: ['pg_trgm', 'uuid-ossp'], installs: undefined })
  expect(await of('vector', 'CREATE EXTENSION vector;')).toEqual({ exitCode: 0, said: [], image: 'pgvector/pgvector:pg19', extensions: ['vector'], installs: undefined })
  // No image has both: the second one is installed.
  expect(await of('both', 'create extension vector;\ncreate extension if not exists postgis;')).toEqual({ exitCode: 0, said: [], image: 'postgis/postgis:19-3.7', extensions: ['postgis', 'vector'], installs: 'postgresql-19-pgvector' })
  expect(await of('comment', '-- create extension timescaledb: not any more\n/* create extension vector; */\ncreate table notes (id uuid);')).toEqual({ exitCode: 0, said: [], image: 'postgres:19-alpine', extensions: [], installs: undefined })
  expect(await of('unknown', 'create extension timescaledb;')).toEqual({ exitCode: 0, said: ['FW-GEN-002'], image: 'postgres:19-alpine', extensions: ['timescaledb'], installs: undefined })
})

test('the tests run without the role that owns the tables, when the application has one', async () => {
  const of = async (name: string, files: Record<string, string>) => {
    const root = project(name, files)
    await makeCi(root)
    const written = workflow(join(root, '.github/workflows/ci.yml'))
    const { env, steps } = written.jobs.check
    const migrates = steps.filter((step) => step.env).map((step) => ({ run: step.run, enters: new URL(step.env!.FELLOW_MIGRATE_DATABASE_URL!).username }))
    return { owner: /create database app owner (\w+);/.exec(commands(written))![1], enters: new URL(env.DATABASE_URL).username, migrates }
  }
  expect(await of('one-role', { '.env.example': 'DATABASE_URL=\n' })).toEqual({ owner: 'app', enters: 'app', migrates: [] })
  expect(await of('two-roles', { '.env.example': 'DATABASE_URL=\n# FELLOW_MIGRATE_DATABASE_URL=\n' })).toEqual({ owner: 'app_owner', enters: 'app', migrates: [{ run: 'bun fellow migrate', enters: 'app_owner' }] })
})

test('the tests run compiled when the script is only the check, and packages wait one day', async () => {
  const of = async (name: string, check: string) => {
    const root = project(name, { 'package.json': JSON.stringify({ name, scripts: { check } }) })
    await makeCi(root)
    return { run: commands(workflow(join(root, '.github/workflows/ci.yml'))).split('\n').find((line) => line.startsWith('bun run check')), settings: Bun.TOML.parse(readFileSync(join(root, 'bunfig.toml'), 'utf8')) as { install: Record<string, unknown> } }
  }
  const plain = await of('compiled', 'fellow check --strict --tests')
  expect(plain.run).toBe('bun run check --aot')
  expect(plain.settings.install).toMatchObject({ minimumReleaseAge: 86400, minimumReleaseAgeExcludes: expect.arrayContaining(['@fellowframework/core']) })
  // What is added at the end would go to another command, or is there.
  for (const [index, check] of ['fellow check --tests && bun run e2e', 'fellow check', 'fellow check --tests --aot', 'bun test'].entries()) expect([check, (await of(`other-${index}`, check)).run]).toEqual([check, 'bun run check'])
})

test('running it again changes nothing, and what somebody edited stays', async () => {
  const root = project('again')
  expect((await makeCi(root)).steps).toEqual(['create .github/workflows/ci.yml', 'create bunfig.toml'])
  expect((await makeCi(root)).steps).toEqual(['unchanged .github/workflows/ci.yml'])
  writeFileSync(join(root, '.github/workflows/ci.yml'), readFileSync(join(root, '.github/workflows/ci.yml'), 'utf8').replace('timeout-minutes: 15', 'timeout-minutes: 30'))
  expect(await makeCi(root)).toMatchObject({ exitCode: 1, steps: ['conflict .github/workflows/ci.yml'] })
})

test('a workflow and the settings that were there stay as they are', async () => {
  const root = project('existing', { '.github/workflows/ci.yml': 'name: ci\non: push\njobs: {}\n', 'bunfig.toml': '[install]\nexact = true\n' })
  expect(await makeCi(root)).toMatchObject({ exitCode: 0, steps: ['create .github/workflows/fellow.yml', 'update bunfig.toml'] })
  expect(readFileSync(join(root, '.github/workflows/ci.yml'), 'utf8')).toBe('name: ci\non: push\njobs: {}\n')
  expect(Bun.TOML.parse(readFileSync(join(root, 'bunfig.toml'), 'utf8'))).toMatchObject({ install: { exact: true }, lint: { rules: { '@typescript-eslint/no-floating-promises': 'error' } } })
  expect((await makeCi(root)).steps).toEqual(['unchanged .github/workflows/fellow.yml'])
})

test('in a repository with several applications, each one has its workflow at the top', async () => {
  const top = join(base, 'mono')
  mkdirSync(join(top, '.git'), { recursive: true })
  const [api, site] = [project('mono/apps/api'), project('mono/apps/site')]
  expect((await makeCi(api)).steps).toEqual(['create ../../.github/workflows/api.yml', 'create bunfig.toml'])
  expect((await makeCi(site)).steps).toEqual(['create ../../.github/workflows/site.yml', 'create bunfig.toml'])
  expect((await makeCi(api)).steps).toEqual(['unchanged ../../.github/workflows/api.yml'])
  expect(workflow(join(top, '.github/workflows/api.yml'))).toMatchObject({ name: 'api', defaults: { run: { 'working-directory': 'apps/api' } } })
  expect(existsSync(join(api, '.github'))).toBe(false)
})

test('no workflow cancels another one, and each application of the repository has its own', async () => {
  const top = join(base, 'same-names')
  mkdirSync(join(top, '.git'), { recursive: true })
  const groups = new Set<string>()
  const folders = ['shop/api', 'blog/api', 'crm/api', '@acme/api', 'apps/a #b', 'apps/x: y', 'apps/joão', 'apps/123']
  for (const folder of folders) {
    const root = project(`same-names/${folder}`)
    const { exitCode, steps } = await makeCi(root)
    expect([folder, exitCode, steps!.length]).toEqual([folder, 0, 2])
    const written = Bun.YAML.parse(readFileSync(join(root, steps![0]!.replace('create ', '')), 'utf8')) as Workflow & { concurrency: { group: string } }
    expect(written.defaults!.run['working-directory']).toBe(folder)
    expect(typeof written.name).toBe('string')
    groups.add(written.concurrency.group)
    expect((await makeCi(root)).steps).toEqual([steps![0]!.replace('create', 'unchanged')])
  }
  expect(groups.size).toBe(folders.length)
  // `name: ci`, with the group that the documentation of GitHub gives.
  const theirs = project('theirs', { '.github/workflows/ci.yml': 'name: ci\nconcurrency: { group: "${{ github.workflow }}-${{ github.ref }}", cancel-in-progress: true }\n' })
  await makeCi(theirs)
  expect(Bun.YAML.parse(readFileSync(join(theirs, '.github/workflows/fellow.yml'), 'utf8'))).toMatchObject({ name: 'fellow', concurrency: { group: 'fellow-fellow-${{ github.ref }}' } })
})

test('a new project in a folder that has something keeps the workflow and the settings of the repository', async () => {
  const files = { 'index.html': '<!doctype html>\n', '.github/workflows/ci.yml': 'name: deploy\non: push\njobs: {}\n', 'bunfig.toml': '[install.scopes]\nacme = "https://npm.acme.example"\n' }
  for (const force of [[], ['--force']]) {
    const root = join(base, `new-in-place${force.length}`)
    for (const [file, text] of Object.entries(files)) {
      mkdirSync(dirname(join(root, file)), { recursive: true })
      writeFileSync(join(root, file), text)
    }
    const child = Bun.spawn([process.execPath, bin, 'new', 'shop', '--template', 'api', '--dir', root, '--json', ...force], { stdout: 'pipe', stderr: 'pipe', env: { ...process.env, FELLOW_NO_LOG: '1' } })
    const { diagnostics } = JSON.parse(await new Response(child.stdout).text()) as { diagnostics: Diagnostic[] }
    expect([await child.exited, diagnostics]).toEqual([0, []])
    expect(readFileSync(join(root, '.github/workflows/ci.yml'), 'utf8')).toBe(files['.github/workflows/ci.yml'])
    expect(workflow(join(root, '.github/workflows/fellow.yml')).name).toBe('fellow')
    expect(readFileSync(join(root, 'bunfig.toml'), 'utf8')).toStartWith(files['bunfig.toml'])
    expect(Bun.TOML.parse(readFileSync(join(root, 'bunfig.toml'), 'utf8'))).toMatchObject({ install: { scopes: { acme: 'https://npm.acme.example' } }, lint: { rules: {} } })
  }
})

test('settings half written are said, and nothing is written', async () => {
  const root = project('half', { 'bunfig.toml': '[install\n' })
  expect(await makeCi(root)).toMatchObject({ exitCode: 1, diagnostics: [{ id: 'FW-ERR-project.invalid', message: expect.stringContaining('bunfig.toml could not be read') }] })
  expect(existsSync(join(root, '.github'))).toBe(false)
})
