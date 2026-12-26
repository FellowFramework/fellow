import { existsSync, readFileSync } from 'node:fs'
import { basename, dirname, join, relative } from 'node:path'
import { FellowError, type Diagnostic } from '@fellowframework/core'
import { executePlan, type PlannedFile } from './plan'
import { GENERATOR_OPTIONS } from './generators'
import { isAstroSite, type Command } from './runtime'

/** Extensions that every image of PostgreSQL 19 has. */
const INCLUDED = new Set('amcheck autoinc bloom btree_gin btree_gist citext cube dblink dict_int dict_xsyn earthdistance file_fdw fuzzystrmatch hstore insert_username intagg intarray isn lo ltree moddatetime pageinspect pg_buffercache pg_freespacemap pg_logicalinspect pg_prewarm pg_stash_advice pg_stat_statements pg_surgery pg_trgm pg_visibility pg_walinspect pgcrypto pgrowlocks pgstattuple plpgsql postgres_fdw refint seg sslinfo tablefunc tcn tsm_system_rows tsm_system_time unaccent uuid-ossp xml2'.split(' '))
/** Those that come in an image of their own. The first of the list has a package for the others. */
const IMAGES = [
  { has: /^(?:postgis|address_standardizer)/, image: 'postgis/postgis:19-3.7', package: 'postgresql-19-postgis-3' },
  { has: /^vector$/, image: 'pgvector/pgvector:pg19', package: 'postgresql-19-pgvector' },
]
const isKnown = (extension: string) => INCLUDED.has(extension) || IMAGES.some(({ has }) => has.test(extension))
const WRITTEN_BY = '`fellow make:ci` wrote it'

const LINT = `# What \`bun lint\` looks for, alone or inside \`fellow check\`. The types are the type checker's work: from
# typescript-eslint come only the rules about what goes wrong when the code runs.
[lint]
ignorePatterns = ["src/fellow.gen.ts", "public/", ".output/"]

[lint.rules]
"@typescript-eslint/*" = "off"
"@typescript-eslint/no-floating-promises" = "error"
"@typescript-eslint/no-misused-promises" = "error"
"@typescript-eslint/no-unused-vars" = "warn"
"@typescript-eslint/only-throw-error" = ["error", { allowThrowingUnknown = true }]
"@typescript-eslint/prefer-promise-reject-errors" = ["error", { allowThrowingUnknown = true }]
"@typescript-eslint/return-await" = ["error", "error-handling-correctness-only"]
"@typescript-eslint/switch-exhaustiveness-check" = ["error", { considerDefaultExhaustiveForUnions = true }]
# Code that takes control characters out of what a person sent names them, and is right.
"no-control-regex" = "off"
`
const LINT_REACT = `
# On the server, a function whose name begins with \`use\` is not a hook of React.
[[lint.overrides]]
files = ["app.ts", "modules/**/*.ts"]
rules = { "react-hooks/rules-of-hooks" = "off" }
`

/**
 * `[install]` for `bunfig.toml`. Most versions published by who stole an account are taken down within hours. The packages of
 * Fellow are named one by one, because Bun reads no `*` here. One day, and not three: Bun leaves out, without a word, a peer
 * dependency whose only version is younger, and Nitro is one.
 */
const INSTALL = `[install]
# A version of a package is installed one day after it was published, and not before.
minimumReleaseAge = 86400
minimumReleaseAgeExcludes = [${['core', 'cli', 'build', 'vue', 'react', 'astro', 'ask'].map((name) => `"@fellowframework/${name}"`).join(', ')}]
`

/** `[lint]` for `bunfig.toml`: what makes `fellow check` run the linter. */
export const lintSection = (react: boolean) => LINT + (react ? LINT_REACT : '')

/** A text as YAML reads it back: `@acme/api` and `apps/a #b` need quotes. */
function yamlText(text: string): string {
  try {
    if ((Bun.YAML.parse(`a: ${text}`) as { a: unknown }).a === text) return text
  } catch {
    // It is not YAML without them.
  }
  return JSON.stringify(text)
}

/**
 * What a change has to pass before it is merged, for GitHub Actions. `folder` is where the application is in its
 * repository, when that is not the top of it. A group that cancels is of the whole repository, so `name`, the one of the
 * file, is in it. `owner`: the tables belong to a role that only the migrations use, and the tests run without it.
 */
function ciWorkflow(options: { name: string; aot?: boolean; astro?: boolean; extensions?: string[]; folder?: string; owner?: boolean }): string {
  const extensions = (options.extensions ?? []).filter((name) => /^[\w-]+$/.test(name)).sort()
  const [own, ...others] = IMAGES.filter(({ has }) => extensions.some((name) => has.test(name)))
  const head = `# What a change has to pass before it is merged. ${WRITTEN_BY}, and it is yours to edit.
name: ${yamlText(options.name)}

on:
  pull_request:
  push:
    branches: [main]

permissions:
  contents: read

concurrency:
  group: fellow-${options.name}-\${{ github.ref }}
  cancel-in-progress: true
${options.folder ? `\ndefaults:\n  run:\n    working-directory: ${yamlText(options.folder)}\n` : ''}
jobs:
  # A known fault of a package is of no change in particular, so it does not stop the job of the change.
  packages:
    runs-on: ubuntu-latest
    timeout-minutes: 5
    steps:
      - uses: actions/checkout@v7
      - uses: oven-sh/setup-bun@v2
        with:
          bun-version: ${Bun.version}
      - run: bun audit --prod --audit-level=high
  check:
    runs-on: ubuntu-latest
    timeout-minutes: 15
`
  const setup = `      - uses: actions/checkout@v7
      - uses: oven-sh/setup-bun@v2
        with:
          bun-version: ${Bun.version}
      - run: bun install --frozen-lockfile
`
  if (options.astro) return `${head}    steps:\n${setup}      - run: bun run build\n      - run: bun run check\n`
  return `${head}    services:
      postgres:
        image: ${own?.image ?? 'postgres:19-alpine'}
        env:
          POSTGRES_PASSWORD: postgres
        ports: ['127.0.0.1:5432:5432']
        options: --health-cmd "pg_isready -U postgres" --health-interval 2s --health-retries 30
    env:
      DATABASE_URL: postgres://app:app@127.0.0.1:5432/app
    steps:
${setup}${others.length > 0 ? `      - name: Add the extensions that the image does not have
        run: docker exec \${{ job.services.postgres.id }} bash -c 'apt-get update -qq && apt-get install -y -qq --no-install-recommends ${others.map((other) => other.package).join(' ')}'
` : ''}      # Row-level security does not apply to a superuser: with one, a test of isolation proves nothing.
      - name: Create the ${options.owner ? 'roles' : 'role'} and the database of the application
        run: |
          echo "FELLOW_SECRET=$(openssl rand -hex 32)" >> "$GITHUB_ENV"
          docker exec -i \${{ job.services.postgres.id }} psql -U postgres -v ON_ERROR_STOP=1 <<'SQL'
          create role app login password 'app' nosuperuser nocreatedb nocreaterole nobypassrls;
${options.owner ? `          create role app_owner login password 'app' nosuperuser nocreatedb nocreaterole nobypassrls;
          create database app owner app_owner;` : '          create database app owner app;'}
${extensions.length > 0 ? `          \\c app\n${extensions.map((name) => `          create extension if not exists "${name}";\n`).join('')}` : ''}          SQL
      - run: bun fellow migrate
${options.owner ? `        env:
          # The role that owns the tables. The tests run without it, as the application does.
          FELLOW_MIGRATE_DATABASE_URL: postgres://app_owner:app@127.0.0.1:5432/app
` : ''}      - run: bun run check${options.aot ? ' --aot' : ''}
      - run: bun fellow build
`
}

/** The extensions the migrations of a project ask for. */
function extensionsOf(root: string): string[] {
  const names = [...new Bun.Glob('modules/*/migrations/*.sql').scanSync(root)].flatMap((file) =>
    [...readFileSync(join(root, file), 'utf8').replace(/--[^\n]*|\/\*[\s\S]*?\*\//g, '').matchAll(/create\s+extension\s+(?:if\s+not\s+exists\s+)?(?:"([^"]+)"|(\w+))/gi)].map((match) => match[1] ?? match[2]!.toLowerCase()),
  )
  return [...new Set(names)]
}

/** Where a project is in its repository: `''` at the top, or without one. */
export function folderInRepository(root: string): string {
  for (let top = root; dirname(top) !== top; top = dirname(top)) if (existsSync(join(top, '.git'))) return relative(top, root).replaceAll('\\', '/')
  return ''
}

/**
 * The file of the workflow. GitHub reads them at the top of the repository, which may have one for another application
 * or one that somebody else wrote: that one stays as it is.
 */
function workflowFile(root: string, folder: string): string {
  const dir = `${'../'.repeat(folder ? folder.split('/').length : 0)}.github/workflows`
  const word = (text: string) => text.normalize('NFD').replace(/\p{M}/gu, '').replace(/[^\w.-]+/g, '-').replace(/^[-.]+|[-.]+$/g, '') || 'app'
  const names = folder ? [word(basename(folder)), word(folder), `fellow-${word(folder)}`] : ['ci', 'fellow', 'fellow-ci']
  const isFree = (name: string) => {
    const path = join(root, dir, `${name}.yml`)
    if (!existsSync(path)) return true
    const text = readFileSync(path, 'utf8')
    return text.includes(WRITTEN_BY) && (/^ {4}working-directory: (.*)$/m.exec(text)?.[1] ?? '') === (folder && yamlText(folder))
  }
  return `${dir}/${names.find(isFree) ?? names.at(-1)}.yml`
}

/** What checks each change of a project, beside what is there: the workflow, and the rules of the linter in `bunfig.toml`. */
export function ciFiles(root: string, options: { aot?: boolean; astro?: boolean; react?: boolean; extensions?: string[]; owner?: boolean }): PlannedFile[] {
  const folder = folderInRepository(root)
  const path = workflowFile(root, folder)
  const files: PlannedFile[] = [{ path, content: ciWorkflow({ ...options, folder, name: basename(path, '.yml') }) }]
  if (options.astro) return files
  const bunfig = existsSync(join(root, 'bunfig.toml')) ? readFileSync(join(root, 'bunfig.toml'), 'utf8') : ''
  let settings: object
  try {
    settings = Bun.TOML.parse(bunfig)
  } catch (cause) {
    throw new FellowError('project.invalid', `bunfig.toml could not be read: ${(cause as Error).message}.`)
  }
  const missing = [...('install' in settings ? [] : [INSTALL]), ...('lint' in settings ? [] : [lintSection(options.react === true)])]
  return missing.length === 0 ? files : [...files, { path: 'bunfig.toml', content: [...(bunfig.trim() ? [`${bunfig.trimEnd()}\n`] : []), ...missing].join('\n'), intent: 'update' }]
}

export const ciCommands: Command[] = [
  {
    name: 'make:ci',
    summary: 'Create what a new project has to check each change: the workflow of GitHub Actions and the rules of `bun lint` that `fellow check` runs.',
    usage: 'fellow make:ci',
    options: [...GENERATOR_OPTIONS],
    mutates: true,
    async run(context) {
      const astro = isAstroSite(context.root) && !existsSync(join(context.root, 'modules'))
      const extensions = extensionsOf(context.root)
      const manifest = join(context.root, 'package.json')
      const example = join(context.root, '.env.example')
      const files = ciFiles(context.root, {
        // The tests run as what `fellow build` compiles, when the script is only the check.
        aot: existsSync(manifest) && /"check":\s*"fellow check\b(?=[^"&|;]*--tests\b)(?![^"&|;]*--aot\b)[^"&|;]*"/.test(readFileSync(manifest, 'utf8')),
        astro,
        extensions,
        react: existsSync(manifest) && /"react":/.test(readFileSync(manifest, 'utf8')),
        // An application whose code still changes tables while it runs would fail with two roles.
        owner: existsSync(example) && readFileSync(example, 'utf8').includes('FELLOW_MIGRATE_DATABASE_URL'),
      })
      const unknown = extensions.filter((name) => !isKnown(name))
      const notes: Diagnostic[] = unknown.length === 0 || astro ? [] : [{ id: 'FW-GEN-002', severity: 'warning', rule: 'ci-has-the-extensions', file: files[0]!.path, message: `The migrations create ${unknown.join(', ')}, which the image of PostgreSQL in the workflow does not have.`, suggestion: 'Change `image:` to one that has it, or add a step that installs it.' }]
      return executePlan(context, files, notes)
    },
  },
]
