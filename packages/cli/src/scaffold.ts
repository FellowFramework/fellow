import { existsSync, mkdirSync, readdirSync, readFileSync, rmdirSync, symlinkSync, unlinkSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import type { Diagnostic } from '@fellowframework/core'
import {
  planStack,
  renderInstructionFiles,
  renderStackAdr,
  type StackAnswers,
  type StackAssistant,
  type StackBlueprint,
} from '@fellowframework/core/stack'
import { FELLOW_MANIFEST, quickstartCommands } from '@fellowframework/core/manifest'
import { STACK_BLUEPRINT_FILE, loadProject } from '@fellowframework/core/project'
import { UI_COPY, appFile, authFiles, detectLocale, oidcAuthFiles, withAppTypes, type UiLocale } from './generators-app'
import { TYPESCRIPT_RANGE, VUE_MAPPER } from './agent/types'
import { FELLOW_RANGE, moduleFiles, withContracts } from './generators'
import { ciFiles, folderInRepository } from './ci'
import { assertIdentifier } from './names'
import { executePlan, type PlannedFile } from './plan'
import { EXIT, UsageError, renderDiagnostics, requireArg, type Command } from './runtime'
import { detectActiveAssistants, loadStackInput, parseAssistantsFlag } from './stack-commands'
import { writeClientTypes } from './commands'
import { MCP_CONFIG, MCP_CONFIG_FILE } from './agent/mcp-config'
import { startAccess } from './agent/access'
import { renderAgentLayer } from './agent/layer'

const GITIGNORE = `node_modules
.output
.nitro
dist
.env
storage
public/_fellow
# Keep stack blueprint, task plans, evidence and approvals; ignore logs and caches.
.fellow/*
!.fellow/stack.json
!.fellow/tasks/
!.fellow/approvals.json
!.fellow/access.json
!.fellow/trust/
`

function defaultAnswersForTemplate(
  name: string,
  template: TemplateName,
  frontend: PageFrontend = 'vue',
  assistants?: StackAssistant[],
): StackAnswers {
  const projectName = name.replaceAll('_', '-')
  const base: StackAnswers = { projectName, ...(assistants !== undefined ? { assistants } : {}) }
  switch (template) {
    case 'saas':
      return { ...base, kind: 'saas', frontend, database: 'postgres', tenancy: 'multi', auth: 'sessions' }
    case 'astro':
      return { ...base, kind: 'site', frontend: 'astro', database: 'none', deploy: 'cloudflare-static', ask: false }
    case 'api':
      return { ...base, kind: 'api', frontend: 'none', database: 'postgres', tenancy: 'multi', auth: 'bearer', deploy: 'aot-binary', ask: false }
    case 'module':
      return { ...base, kind: 'module', frontend, database: 'postgres' }
    case 'web':
    default:
      return frontend === 'react'
        ? { ...base, kind: 'web-app', frontend: 'react', database: 'none', auth: 'none', deploy: 'aot-binary', ask: false }
        : { ...base, kind: 'web-app', frontend: 'vue', database: 'postgres' }
  }
}

/** The role that owns the tables. `created`: the files of the project create it, and the example is ready to use. */
const ownerExample = (name: string, created: boolean) => `# The role that owns the tables, for \`fellow migrate\` alone: the running application does not need it, and then cannot
# switch off what protects the rows (\`fellow docs deployment\`, "Two roles").
${created ? '' : '# '}FELLOW_MIGRATE_DATABASE_URL=postgres://${name}_owner:${name}_owner@localhost:5432/${name}`

/** Where the database of this computer comes from, and what to change when its port is taken. */
const PORT_EXAMPLE = `# \`docker compose up -d --wait\` starts it on this computer, with the roles below. When another PostgreSQL has the port,
# choose one here and use it in the two addresses.
# POSTGRES_PORT=5433`

const SECRET_EXAMPLE = `# Signs access tokens and file addresses. Leave it empty on this computer: \`fellow dev\` makes one, in .fellow/local/dev-secret.
# A server needs its own, with at least 32 characters: openssl rand -hex 32
FELLOW_SECRET=`

const POSTGRES_ENV_EXAMPLE = (name: string) => `# PostgreSQL 19 connection. Use a role that is NOT a superuser, otherwise row-level security is bypassed.
${PORT_EXAMPLE}
DATABASE_URL=postgres://${name}:${name}@localhost:5432/${name}

${ownerExample(name, true)}

${SECRET_EXAMPLE}
`

function appFiles(name: string, workspace: boolean, locale: UiLocale = 'en'): PlannedFile[] {
  const version = workspace ? 'workspace:*' : FELLOW_RANGE
  const copy = UI_COPY[locale]
  const executable = name.replace(/[^\w.-]/g, '-') || 'fellow-app'
  return [
    {
      path: 'package.json',
      content: `${JSON.stringify(
        {
          name,
          private: true,
          type: 'module',
          scripts: {
            dev: 'fellow dev',
            build: 'fellow build',
            start: `./.output/aot/${executable}`,
            test: 'fellow test',
            check: 'fellow check --strict --tests',
            fellow: 'fellow',
          },
          dependencies: { '@fellowframework/core': version, '@fellowframework/vue': version, '@inertiajs/vue3': '^3.11.0', vue: '^3.5.0' },
          devDependencies: {
            '@fellowframework/build': version,
            '@fellowframework/cli': version,
            '@types/bun': 'latest',
            [VUE_MAPPER.package]: VUE_MAPPER.version,
            'fast-check': '^5.0.1',
            nitro: '3.0.26122300',
            typescript: TYPESCRIPT_RANGE,
          },
          engines: { bun: '>=1.5.0' },
        },
        null,
        2,
      )}\n`,
    },
    {
      path: 'tsconfig.json',
      content: `${JSON.stringify(
        {
          compilerOptions: {
            target: 'ESNext',
            module: 'Preserve',
            moduleResolution: 'bundler',
            lib: ['ESNext', 'DOM', 'DOM.Iterable'],
            strict: true,
            noUncheckedIndexedAccess: true,
            // An agent has one way to write each thing, and does not fall from one `case` into the next.
            erasableSyntaxOnly: true,
            noFallthroughCasesInSwitch: true,
            noImplicitOverride: true,
            skipLibCheck: true,
            noEmit: true,
            allowImportingTsExtensions: true,
            verbatimModuleSyntax: true,
            types: ['bun'],
            paths: { '~/*': ['./*'] },
          },
          contentMappers: [{ package: VUE_MAPPER.package, extensions: ['.vue'] }],
          include: ['modules', 'src', 'app.ts'],
        },
        null,
        2,
      )}\n`,
    },
    {
      path: '.env.example',
      content: POSTGRES_ENV_EXAMPLE(name),
    },
    { path: '.gitignore', content: GITIGNORE },
    { path: MCP_CONFIG_FILE, content: MCP_CONFIG },
    {
      path: 'README.md',
      content: `# ${name}

Built with [Fellow Framework](https://fellow.run).

{{first-steps}}

Create your first module:

\`\`\`bash
bun fellow make:module tasks --description "What people have to do"
bun fellow make:resource tasks.task --fields title:string,done:bool
bun fellow migrate
\`\`\`
`,
    },
    {
      path: 'index.html',
      content: `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>${name}</title>
  </head>
  <body>
    <div id="app"></div>
    <script type="module" src="/src/main.ts"></script>
  </body>
</html>
`,
    },
    {
      path: 'src/main.ts',
      content: `import { createFellowApp } from '@fellowframework/vue'
import { pages } from './fellow.gen'
import './app.css'

void createFellowApp({
  pages,
  title: (title) => (title ? \`\${title} · ${name}\` : '${name}'),
})
`,
    },
    { path: 'app.ts', content: appFile() },
    {
      path: 'modules/home/module.ts',
      content: `import { defineModule } from '@fellowframework/core'

export default defineModule({
  id: 'home',
  version: '0.1.0',
  core: true,
  name: 'Home',
  description: 'Public landing page.',
  fellow: '${FELLOW_RANGE}',
  dependencies: {},
  permissions: {},
})
`,
    },
    { path: 'modules/home/public.ts', content: 'export {}\n' },
    {
      path: 'modules/home/routes/welcome.page.ts',
      content: `import { definePage, z } from '@fellowframework/core'

export default definePage({
  id: 'home.welcome.show',
  path: '/',
  component: 'home/Welcome',
  props: z.object({ app: z.string() }),
  access: 'public',
  tenant: 'none',
  handler: () => ({ app: '${name}' }),
})
`,
    },
    {
      path: 'modules/home/pages/Welcome.vue',
      content: `<script setup lang="ts">
import { Head, useAuth } from '@fellowframework/vue'

defineProps<{ app: string }>()
const { auth } = useAuth()
</script>

<template>
  <Head title="" />
  <main class="page">
    <h1>{{ app }}</h1>
    <p>${copy.welcomeVue}</p>
    <p v-if="auth">${copy.signedInAs} {{ auth.name ?? auth.subject }}.</p>
  </main>
</template>
`,
    },
    {
      path: 'modules/home/tests/welcome.test.ts',
      content: `import { afterAll, beforeAll, expect, test } from 'bun:test'
import { createTestApp, type TestApp } from '@fellowframework/core/testing'

let app: TestApp
beforeAll(async () => {
  app = await createTestApp()
})
afterAll(() => app.close())

test('home.welcome.show renders the welcome page as HTML and over Inertia', async () => {
  const html = await app.call('home.welcome.show')
  expect(html.body).toContain('data-page="app"')
  const page = await app.call('home.welcome.show', { headers: { 'x-inertia': 'true' } })
  expect(page.body.component).toBe('home/Welcome')
})
`,
    },
    {
      path: 'src/app.css',
      content: `:root {
  color-scheme: light dark;
  --fg: #1c1c1c;
  --muted: #6b7280;
  --bg: #fafaf8;
  --card: #ffffff;
  --line: #e5e5e0;
  --accent: #2f5d50;
  --danger: #b42318;
}
@media (prefers-color-scheme: dark) {
  :root { --fg: #ececea; --muted: #9ca3af; --bg: #151514; --card: #1e1e1c; --line: #33332f; --accent: #7fb8a4; --danger: #f97066; }
}
body { margin: 0; font-family: system-ui, sans-serif; color: var(--fg); background: var(--bg); }
.page { max-width: 48rem; margin: 8vh auto; padding: 0 1rem; }
.page.narrow { max-width: 24rem; }
.card { display: grid; gap: 0.75rem; padding: 1rem; margin: 1rem 0; background: var(--card); border: 1px solid var(--line); border-radius: 8px; }
label { display: grid; gap: 0.25rem; }
input, textarea, button { font: inherit; padding: 0.5rem; border: 1px solid var(--line); border-radius: 6px; background: var(--bg); color: var(--fg); }
button { cursor: pointer; background: var(--accent); color: var(--card); border-color: var(--accent); }
button:disabled { opacity: 0.5; cursor: default; }
.error { color: var(--danger); }
.list { padding-left: 1.25rem; }
.pager { display: flex; gap: 0.75rem; align-items: center; }
`,
    },
    {
      path: 'src/env.d.ts',
      content: `declare module '*.css' {}
declare module '*.scss' {}
declare module '*.sass' {}
`,
    },
  ]
}

/** `keys`: the API has keys, and a route that says who the one of a request belongs to. */
function healthModuleFiles(name: string, keys = false): PlannedFile[] {
  return [
    {
      path: 'modules/health/module.ts',
      content: `import { defineModule } from '@fellowframework/core'

export default defineModule({
  id: 'health',
  version: '0.1.0',
  core: true,
  name: 'Health',
  description: '${keys ? 'Whether the API answers, and who is calling it' : 'Public API status route'}.',
  fellow: '${FELLOW_RANGE}',
  dependencies: {},
  permissions: ${keys ? "{\n    'health.whoami.read': 'Ask the API who is calling.',\n  }" : '{}'},
})
`,
    },
    { path: 'modules/health/public.ts', content: 'export {}\n' },
    {
      path: 'modules/health/routes/status.get.ts',
      content: `import { defineRoute, z } from '@fellowframework/core'

export default defineRoute({
  id: 'health.status.get',
  method: 'GET',
  path: '/api/status',
  summary: 'Return service status.',
  access: 'public',
  tenant: 'none',
  output: z.object({ app: z.string(), status: z.literal('ok') }),
  handler: () => ({ app: '${name}', status: 'ok' as const }),
})
`,
    },
    {
      path: 'modules/health/tests/status.test.ts',
      content: `import { afterAll, beforeAll, expect, test } from 'bun:test'
import { createTestApp, type TestApp } from '@fellowframework/core/testing'

let app: TestApp
beforeAll(async () => {
  app = await createTestApp()
})
afterAll(() => app.close())

test('health.status.get returns ok', async () => {
  const response = await app.call('health.status.get')
  expect(response.status).toBe(200)
  expect(response.body).toEqual({ app: '${name}', status: 'ok' })
})
`,
    },
    ...(keys ? whoamiFiles : []),
  ]
}

/** The first route with a permission, and what an API key does and does not do, with a real one. */
const whoamiFiles: PlannedFile[] = [
  {
    path: 'modules/health/routes/whoami.get.ts',
    content: `import { defineRoute, useTenant, z } from '@fellowframework/core'

/** For whoever integrates with this API: which key is this, and what may it do? */
export default defineRoute({
  id: 'health.whoami.get',
  method: 'GET',
  path: '/api/whoami',
  summary: 'Return who is calling: the name of the key, its tenant and its permissions.',
  access: { permission: 'health.whoami.read' },
  tenant: 'required',
  output: z.object({ name: z.string().nullable(), tenant_id: z.uuid(), permissions: z.array(z.string()) }),
  handler: ({ identity }) => ({ name: identity!.name ?? null, tenant_id: useTenant(), permissions: identity!.permissions }),
})
`,
  },
  {
    path: 'modules/health/tests/whoami.test.ts',
    content: `import { afterAll, beforeAll, expect, setSystemTime, test } from 'bun:test'
import { createApiKey, revokeApiKey, runAsTenant } from '@fellowframework/core'
import { createTestApp, type TestApp } from '@fellowframework/core/testing'

let app: TestApp
let tenant: string
beforeAll(async () => {
  app = await createTestApp({ migrate: true })
  tenant = (await app.createTenant()).id
})
afterAll(() => app.close())

const keyFor = (permission: string) => runAsTenant(tenant, () => createApiKey({ name: 'Partner', permissions: [permission] }))
const ask = (secret?: string) => app.request('GET', '/api/whoami', secret ? { headers: { authorization: \`Bearer \${secret}\` } } : {})

test('health.whoami.get says whose key it is', async () => {
  const { secret } = await keyFor('health.whoami.read')
  const { status, body } = await ask(secret)
  expect(status).toBe(200)
  expect(body).toEqual({ name: 'Partner', tenant_id: tenant, permissions: ['health.whoami.read'] })
})

test('without a key, with one for something else and with one that was revoked, nobody enters', async () => {
  expect((await ask()).status).toBe(401)
  expect((await ask((await keyFor('health.other.read')).secret)).status).toBe(403)
  const { key, secret } = await keyFor('health.whoami.read')
  await runAsTenant(tenant, () => revokeApiKey(key.id))
  expect((await ask(secret)).status).toBe(401)
})

test('each key has 120 requests a minute', async () => {
  setSystemTime(new Date('2030-01-01T00:00:01Z')) // the whole test in one minute
  try {
    const [busy, quiet] = [await keyFor('health.whoami.read'), await keyFor('health.whoami.read')]
    const answers: number[] = []
    for (let request = 0; request < 121; request++) answers.push((await ask(busy.secret)).status)
    expect(answers.filter((status) => status === 200)).toHaveLength(120)
    expect(answers.at(-1)).toBe(429)
    expect((await ask(quiet.secret)).status).toBe(200)
  } finally {
    setSystemTime()
  }
})
`,
  },
]

const API_README = `
## Keys

Whoever calls the API has a key, of one tenant and with its own permissions:

\`\`\`bash
bun fellow apikey:create "Partner" --tenant acme --permission health.whoami.read --expires 90d
bun fellow apikey:list --tenant acme
bun fellow apikey:rotate <key> --tenant acme
bun fellow apikey:revoke <key> --tenant acme
\`\`\`

The key goes in the header \`Authorization: Bearer <key>\`. Each key has 120 requests a minute in each route, and after
that the answer is 429 with \`Retry-After\` (\`app.ts\`).
`

function apiFiles(name: string, workspace: boolean, keys: boolean): PlannedFile[] {
  const version = workspace ? 'workspace:*' : FELLOW_RANGE
  const executable = name.replace(/[^\w.-]/g, '-') || 'fellow-app'
  return [
    {
      path: 'package.json',
      content: `${JSON.stringify(
        {
          name,
          private: true,
          type: 'module',
          scripts: {
            dev: 'fellow dev',
            build: 'fellow build',
            start: `./.output/aot/${executable}`,
            test: 'fellow test',
            check: 'fellow check --strict --tests',
            openapi: 'fellow openapi',
            fellow: 'fellow',
          },
          dependencies: { '@fellowframework/core': version },
          devDependencies: {
            '@fellowframework/build': version,
            '@fellowframework/cli': version,
            '@types/bun': 'latest',
            'fast-check': '^5.0.1',
            nitro: '3.0.26122300',
            typescript: TYPESCRIPT_RANGE,
          },
          engines: { bun: '>=1.5.0' },
        },
        null,
        2,
      )}\n`,
    },
    {
      path: 'tsconfig.json',
      content: `${JSON.stringify(
        {
          compilerOptions: {
            target: 'ESNext',
            module: 'Preserve',
            moduleResolution: 'bundler',
            lib: ['ESNext', 'DOM', 'DOM.Iterable'],
            strict: true,
            noUncheckedIndexedAccess: true,
            // An agent has one way to write each thing, and does not fall from one `case` into the next.
            erasableSyntaxOnly: true,
            noFallthroughCasesInSwitch: true,
            noImplicitOverride: true,
            skipLibCheck: true,
            noEmit: true,
            allowImportingTsExtensions: true,
            verbatimModuleSyntax: true,
            types: ['bun'],
            paths: { '~/*': ['./*'] },
          },
          include: ['modules', 'app.ts'],
        },
        null,
        2,
      )}\n`,
    },
    { path: '.env.example', content: POSTGRES_ENV_EXAMPLE(name) },
    { path: '.gitignore', content: GITIGNORE },
    { path: MCP_CONFIG_FILE, content: MCP_CONFIG },
    {
      path: 'README.md',
      content: `# ${name}

Headless API built with [Fellow Framework](https://fellow.run) (Nitro + Bun, no Vue).

{{first-steps}}
${keys ? API_README : ''}
\`\`\`bash
bun fellow openapi          # inspect the OpenAPI 3.2.1 contract
bun fellow build            # build .output/aot/${executable} (AOT executable)
\`\`\`
`,
    },
    { path: 'app.ts', content: appFile({ keys, limits: true }) },
    ...healthModuleFiles(name, keys),
  ]
}

function reactFiles(name: string, workspace: boolean, ask: boolean, locale: UiLocale = 'en'): PlannedFile[] {
  const version = workspace ? 'workspace:*' : FELLOW_RANGE
  const copy = UI_COPY[locale]
  const executable = name.replace(/[^\w.-]/g, '-') || 'fellow-app'
  return [
    {
      path: 'package.json',
      content: `${JSON.stringify(
        {
          name,
          private: true,
          type: 'module',
          scripts: {
            dev: 'fellow dev',
            build: 'fellow build',
            start: `./.output/aot/${executable}`,
            test: 'fellow test',
            check: 'fellow check --strict --tests',
            openapi: 'fellow openapi',
            fellow: 'fellow',
          },
          dependencies: {
            '@fellowframework/core': version,
            '@fellowframework/react': version,
            ...(ask ? { '@fellowframework/ask': version } : {}),
            '@inertiajs/react': '^3.11.0',
            react: '^19.3.1',
            'react-dom': '^19.3.1',
          },
          devDependencies: {
            '@fellowframework/build': version,
            '@fellowframework/cli': version,
            '@types/bun': 'latest',
            '@types/react': '^19.3.0',
            '@types/react-dom': '^19.3.0',
            'fast-check': '^5.0.1',
            nitro: '3.0.26122300',
            typescript: TYPESCRIPT_RANGE,
          },
          engines: { bun: '>=1.5.0' },
        },
        null,
        2,
      )}\n`,
    },
    {
      path: 'tsconfig.json',
      content: `${JSON.stringify(
        {
          compilerOptions: {
            target: 'ESNext',
            module: 'Preserve',
            moduleResolution: 'bundler',
            lib: ['ESNext', 'DOM', 'DOM.Iterable'],
            jsx: 'react-jsx',
            strict: true,
            noUncheckedIndexedAccess: true,
            // An agent has one way to write each thing, and does not fall from one `case` into the next.
            erasableSyntaxOnly: true,
            noFallthroughCasesInSwitch: true,
            noImplicitOverride: true,
            skipLibCheck: true,
            noEmit: true,
            allowImportingTsExtensions: true,
            verbatimModuleSyntax: true,
            types: ['bun'],
            paths: { '~/*': ['./*'] },
          },
          include: ['modules', 'src', 'app.ts'],
        },
        null,
        2,
      )}\n`,
    },
    { path: '.env.example', content: '# No required environment variables yet. Add DATABASE_URL, FELLOW_MIGRATE_DATABASE_URL or FELLOW_SECRET when you enable persistence or auth.\n' },
    { path: '.gitignore', content: GITIGNORE },
    { path: MCP_CONFIG_FILE, content: MCP_CONFIG },
    {
      path: 'README.md',
      content: `# ${name}

React 19.3 application built with [Fellow Framework](https://fellow.run) over Inertia v3 (\`@fellowframework/react\`), Bun.build and Nitro 3 (no Vite, no Node.js).

{{first-steps}}

\`\`\`bash
bun fellow types            # generate src/fellow.gen.ts (api client, routes and pages)
bun fellow build            # build .output/aot/${executable} (AOT executable + public/)
\`\`\`

Create new React Inertia pages with \`bun fellow make:page home/About\` or a full resource with \`bun fellow make:resource <module>.<entity> --fields title:string --page\`.
`,
    },
    {
      path: 'index.html',
      content: `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>${name}</title>
  </head>
  <body>
    <div id="app"></div>
    <script type="module" src="/src/main.tsx"></script>
  </body>
</html>
`,
    },
    {
      path: 'src/main.tsx',
      content: `import { createFellowApp } from '@fellowframework/react'
import { pages } from './fellow.gen'
import './app.css'
${ask ? "import '@fellowframework/ask/element'\n" : ''}
void createFellowApp({
  pages,
  title: (title) => (title ? \`\${title} · ${name}\` : '${name}'),
})
`,
    },
    {
      path: 'src/app.css',
      content: `:root {
  color-scheme: light dark;
  --fg: #1c1c1c;
  --bg: #fafaf8;
}
@media (prefers-color-scheme: dark) {
  :root { --fg: #ececea; --bg: #151514; }
}
body { margin: 0; font-family: system-ui, sans-serif; color: var(--fg); background: var(--bg); }
.page { max-width: 48rem; margin: 8vh auto; padding: 0 1rem; }
`,
    },
    {
      path: 'src/env.d.ts',
      content: `declare module '*.css' {}
declare module '*.scss' {}
declare module '*.sass' {}
`,
    },
    { path: 'app.ts', content: appFile({ tenancy: false }) },
    {
      path: 'modules/home/module.ts',
      content: `import { defineModule } from '@fellowframework/core'

export default defineModule({
  id: 'home',
  version: '0.1.0',
  core: true,
  name: 'Home',
  description: 'Public landing page and health status endpoint.',
  fellow: '${FELLOW_RANGE}',
  dependencies: {},
  permissions: {},
})
`,
    },
    { path: 'modules/home/public.ts', content: 'export {}\n' },
    {
      path: 'modules/home/routes/welcome.page.ts',
      content: `import { definePage, z } from '@fellowframework/core'

export default definePage({
  id: 'home.welcome.show',
  path: '/',
  component: 'home/Welcome',
  summary: 'Public React 19.3 + Inertia v3 landing page',
  props: z.object({ app: z.string() }),
  access: 'public',
  tenant: 'none',
  handler: () => ({ app: '${name}' }),
})
`,
    },
    {
      path: 'modules/home/routes/status.get.ts',
      content: `import { defineRoute, z } from '@fellowframework/core'

export default defineRoute({
  id: 'home.status.get',
  method: 'GET',
  path: '/api/status',
  summary: 'Health and status probe',
  output: z.object({ ok: z.boolean(), app: z.string(), status: z.string() }),
  access: 'public',
  tenant: 'none',
  handler: () => ({ ok: true, app: '${name}', status: 'ok' }),
})
`,
    },
    {
      path: 'modules/home/pages/Welcome.tsx',
      content: `import { Head, useAuth, useQuery } from '@fellowframework/react'
import { api } from '~/src/fellow.gen'

export default function Welcome({ app }: { app: string }) {
  const { auth } = useAuth()
  const status = useQuery(api, 'home.status.get')

  return (
    <>
      <Head title="" />
      <main className="page">
        <h1>{app}</h1>
        <p>${copy.welcomeReact}</p>
        <p>
          ${copy.apiStatus}{' '}
          <code>{status.data ? \`\${status.data.status} (\${status.data.app})\` : status.error ? status.error.message : '${copy.loadingLower}'}</code>
        </p>
        {auth && <p>${copy.signedInAs} {auth.name ?? auth.subject}.</p>}
      </main>
    </>
  )
}
`,
    },
    {
      path: 'modules/home/tests/welcome.test.ts',
      content: `import { afterAll, beforeAll, expect, test } from 'bun:test'
import { createTestApp, type TestApp } from '@fellowframework/core/testing'

let app: TestApp
beforeAll(async () => {
  app = await createTestApp()
})
afterAll(() => app.close())

test('home.welcome.show renders the React Inertia page as HTML and over Inertia', async () => {
  const html = await app.call('home.welcome.show')
  expect(html.status).toBe(200)
  expect(html.body).toContain('data-page="app"')
  const page = await app.call('home.welcome.show', { headers: { 'x-inertia': 'true' } })
  expect(page.status).toBe(200)
  expect(page.body.component).toBe('home/Welcome')
  expect(page.body.props.app).toBe('${name}')
})

test('home.status.get returns ok', async () => {
  const response = await app.call('home.status.get')
  expect(response.status).toBe(200)
  expect(response.body).toEqual({ ok: true, app: '${name}', status: 'ok' })
})
`,
    },
  ]
}

function astroFiles(name: string, workspace: boolean, ask: boolean): PlannedFile[] {
  const version = workspace ? 'workspace:*' : FELLOW_RANGE
  const dependencies: Record<string, string> = {
    '@fellowframework/astro': version,
    '@fellowframework/core': version,
    ...(ask ? { '@fellowframework/ask': version } : {}),
    astro: '^7.4.14',
  }
  return [
    {
      path: 'package.json',
      content: `${JSON.stringify(
        {
          name,
          private: true,
          type: 'module',
          scripts: {
            dev: 'astro dev',
            build: 'astro build',
            preview: 'astro preview',
            check: 'fellow docs:check dist',
            typecheck: 'astro sync && fellow check',
            fellow: 'fellow',
          },
          dependencies,
          devDependencies: {
            // TypeScript 7.1 reads `.astro` files through this content mapper: `fellow check` covers pages and components.
            '@astrojs/ts-content-mapper': '^0.2.1',
            '@fellowframework/cli': version,
            '@types/bun': 'latest',
            typescript: TYPESCRIPT_RANGE,
          },
          engines: { bun: '>=1.5.0' },
        },
        null,
        2,
      )}\n`,
    },
    {
      path: 'tsconfig.json',
      content: `${JSON.stringify({ extends: 'astro/tsconfigs/strict', contentMappers: [{ package: '@astrojs/ts-content-mapper', extensions: ['.astro'] }], include: ['.astro/types.d.ts', '**/*'], exclude: ['dist'] }, null, 2)}\n`,
    },
    {
      path: 'astro.config.ts',
      content: `import { defineConfig } from 'astro/config'
import fellow from '@fellowframework/astro'

export default defineConfig({
  integrations: [fellow({ headers: true })],
})
`,
    },
    { path: '.gitignore', content: `${GITIGNORE}.astro\n` },
    { path: MCP_CONFIG_FILE, content: MCP_CONFIG },
    {
      path: 'README.md',
      content: `# ${name}

Built with Astro and [\`@fellowframework/astro\`](https://fellow.run/docs/astro).

\`\`\`bash
bun install
bun run dev       # start Astro dev server
bun run build     # build static HTML + /llms.txt + /docs.json + /sitemap.xml
bun run check     # verify built HTML and Markdown against the Fellow release
\`\`\`
`,
    },
    {
      path: 'src/env.d.ts',
      content: `/// <reference types="astro/client" />\n/// <reference types="@fellowframework/astro/virtual" />\n`,
    },
    {
      path: 'src/content.config.ts',
      content: `import { defineCollection } from 'astro:content'
import { fellowDocs } from '@fellowframework/astro'

export const collections = {
  docs: defineCollection({ loader: fellowDocs() }),
}
`,
    },
    {
      path: 'src/pages/index.astro',
      content: `---
import { version } from 'virtual:fellow'
---
<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>${name}</title>
  </head>
  <body>
    <main style="max-width: 48rem; margin: 4rem auto; padding: 0 1rem; font-family: system-ui, sans-serif;">
      <h1>${name}</h1>
      <p>Astro site powered by Fellow Framework <code>{version}</code>.</p>
      <p><a href="/docs">Read documentation</a> · <a href="/llms.txt">llms.txt</a></p>${ask ? '\n      <fellow-ask source="/llms-full.txt" placeholder="Ask about this site"></fellow-ask>\n      <script>import "@fellowframework/ask/element"</script>' : ''}
    </main>
  </body>
</html>
`,
    },
    {
      path: 'src/pages/docs/index.astro',
      content: `---
import { getCollection } from 'astro:content'
const entries = (await getCollection('docs')).sort((a, b) => a.data.order - b.data.order)
---
<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <title>Docs · ${name}</title>
  </head>
  <body>
    <main style="max-width: 48rem; margin: 4rem auto; padding: 0 1rem; font-family: system-ui, sans-serif;">
      <h1>Documentation</h1>
      <ul>
        {entries.map((entry) => (
          <li><a href={\`/docs/\${entry.id}\`}>{entry.data.title}</a> — {entry.data.description}</li>
        ))}
      </ul>
    </main>
  </body>
</html>
`,
    },
    {
      path: 'src/pages/docs/[...slug].astro',
      content: `---
import { getCollection, render } from 'astro:content'

export async function getStaticPaths() {
  const entries = await getCollection('docs')
  return entries.map((entry) => ({ params: { slug: entry.id }, props: { entry } }))
}

const { entry } = Astro.props
const { Content } = await render(entry)
---
<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <title>{entry.data.title} · ${name}</title>
  </head>
  <body>
    <main style="max-width: 48rem; margin: 4rem auto; padding: 0 1rem; font-family: system-ui, sans-serif;">
      <p><a href="/docs">← All docs</a></p>
      <Content />
    </main>
  </body>
</html>
`,
    },
  ]
}

function renderEnvExample(blueprint: StackBlueprint): string {
  if (blueprint.env.length === 0) {
    return '# No required environment variables for this stack.\n'
  }
  const { answers, name } = blueprint
  const entry = (variable: StackBlueprint['env'][number]): string[] => {
    if (variable.name === 'FELLOW_SECRET') return [SECRET_EXAMPLE]
    if (variable.name !== 'DATABASE_URL') return [`# ${variable.description}\n${variable.name}=${variable.example}`]
    return [`# ${variable.description}\n${answers.docker ? `${PORT_EXAMPLE}\n` : ''}DATABASE_URL=${variable.example}`, ownerExample(name, answers.docker)]
  }
  return `${blueprint.env.flatMap(entry).join('\n\n')}\n`
}

function renderAppTs(blueprint: StackBlueprint): string {
  const { answers } = blueprint
  const imports: string[] = []
  const channels: string[] = []
  if (answers.notifications.includes('database')) {
    imports.push('databaseChannel')
    channels.push('      database: databaseChannel(),')
  }
  if (answers.notifications.includes('smtp')) {
    imports.push('smtpChannel')
    channels.push("      ...(process.env.SMTP_URL ? { mail: smtpChannel({ url: process.env.SMTP_URL, from: process.env.MAIL_FROM ?? 'no-reply@example.com' }) } : {}),")
  }
  if (answers.notifications.includes('webhook')) {
    imports.push('webhookChannel')
    channels.push('      ...(process.env.NOTIFICATION_WEBHOOK_URL ? { sms: webhookChannel({ url: process.env.NOTIFICATION_WEBHOOK_URL }) } : {}),')
  }
  const fields: string[] = []
  if (answers.knowledge !== 'none') {
    fields.push(`  knowledge: { sources: ${answers.knowledge === 'docs' ? "['docs']" : "['docs', 'contracts']"}, access: ${answers.auth === 'none' ? "'public'" : "'authenticated'"} },`)
  }
  if (channels.length > 0) {
    imports.unshift('configureNotifications')
    fields.push('  boot() {', '    configureNotifications({', ...channels, '    })', '  },')
  }
  const hasPages = blueprint.template !== 'api' && blueprint.template !== 'astro'
  return appFile({
    tenancy: answers.tenancy === 'multi',
    activation: answers.tenancy === 'multi' && answers.kind !== 'api',
    sessions: answers.auth === 'sessions',
    keys: answers.auth === 'bearer' && answers.database === 'postgres',
    limits: blueprint.template === 'api',
    dashboard: blueprint.template === 'saas' && answers.auth === 'sessions',
    loginPath: !hasPages ? undefined : answers.auth === 'oidc' ? '/api/oidc/login' : answers.auth === 'sessions' ? '/login' : undefined,
    imports,
    fields,
  })
}

function renderDockerFiles(blueprint: StackBlueprint): PlannedFile[] {
  const { answers } = blueprint
  const needsPg = answers.database === 'postgres'
  const needsRedis = answers.cache === 'redis'
  const needsS3 = answers.storage === 's3'
  if (!answers.docker || (!needsPg && !needsRedis && !needsS3)) return []

  const pgImage = answers.pgvector ? 'pgvector/pgvector:pg19' : 'postgres:19-alpine'
  const services: string[] = []
  const volumes: string[] = []

  if (needsPg) {
    services.push(`  postgres:
    image: ${pgImage}
    environment:
      POSTGRES_USER: postgres
      POSTGRES_PASSWORD: postgres
      POSTGRES_DB: ${blueprint.name}
    ports:
      - "127.0.0.1:\${POSTGRES_PORT:-5432}:5432"
    healthcheck:
      # Over TCP: while the container creates the roles, PostgreSQL answers only inside it.
      test: ["CMD", "pg_isready", "-h", "127.0.0.1", "-U", "postgres", "-d", "${blueprint.name}"]
      interval: 1s
      timeout: 3s
      retries: 60
    volumes:
      - pgdata:/var/lib/postgresql
      - ./docker/postgres-init.sql:/docker-entrypoint-initdb.d/01-fellow-role.sql:ro`)
    volumes.push('  pgdata:')
  }
  if (needsRedis) {
    services.push(`  # Any server that speaks the Redis protocol works here: Valkey, Redis or KiviDB.
  cache:
    image: valkey/valkey:9-alpine
    ports:
      - "127.0.0.1:6379:6379"`)
  }
  if (needsS3) {
    services.push(`  minio:
    image: minio/minio:latest
    command: server /data --console-address ":9001"
    environment:
      MINIO_ROOT_USER: minioadmin
      MINIO_ROOT_PASSWORD: minioadmin
    ports:
      - "127.0.0.1:9000:9000"
      - "127.0.0.1:9001:9001"
    volumes:
      - miniodata:/data`)
    volumes.push('  miniodata:')
  }

  const compose = `# Services of ${blueprint.name} on this computer, for development.
# They answer only at 127.0.0.1, so these passwords are of no use from the network.
# Start with: docker compose up -d --wait
services:
${services.join('\n\n')}
${volumes.length ? `\nvolumes:\n${volumes.join('\n')}\n` : ''}`

  const files: PlannedFile[] = [{ path: 'docker-compose.yml', content: compose }]
  if (needsPg) {
    files.push({
      path: 'docker/postgres-init.sql',
      content: `-- Runs once as superuser during container initialization.
${answers.pgvector ? '-- Install pgvector as superuser (application migrations run under a non-superuser role).\nCREATE EXTENSION IF NOT EXISTS vector;\n\n' : ''}-- Two roles, and no superuser, so that PostgreSQL enforces row-level security. The first owns the tables, and only
-- \`fellow migrate\` enters with it, which opens them to the second: the application reads and writes rows, and
-- cannot change what protects them.
CREATE ROLE "${blueprint.name}_owner" LOGIN PASSWORD '${blueprint.name}_owner' NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
CREATE ROLE "${blueprint.name}" LOGIN PASSWORD '${blueprint.name}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
ALTER DATABASE "${blueprint.name}" OWNER TO "${blueprint.name}_owner";
`,
    })
  }
  return files
}

export const PAGE_FRONTENDS = ['vue', 'react'] as const
export type PageFrontend = (typeof PAGE_FRONTENDS)[number]

/** Application templates. Each is the base app plus the output of the generators it names. */
export const TEMPLATES = {
  web: 'Web application with a home module and page (Vue 3 by default, or React 19 via --frontend react).',
  saas: 'Multi-tenant SaaS: web plus the accounts module (users, memberships, sign-in) and per-tenant module activation (Vue 3 or React 19 via --frontend).',
  astro: 'Astro site integrated with Fellow docs, virtual:fellow manifest, generated agent routes and optional <fellow-ask>.',
  api: 'Headless typed API without a front end: PostgreSQL, API keys for each tenant, rate limits, OpenAPI 3.2.1 and browser-safe contracts (for mobile, services or separate SPAs).',
  module: 'Module authoring: web host app (Vue 3 or React 19 via --frontend) plus a module skeleton ready to be tested, packed, signed and published to a registry.',
} as const
export type TemplateName = keyof typeof TEMPLATES

/** Shorthand template aliases kept for ergonomics and backwards compatibility. */
export const TEMPLATE_ALIASES: Record<string, { template: TemplateName; frontend: PageFrontend }> = {
  vue: { template: 'web', frontend: 'vue' },
  react: { template: 'web', frontend: 'react' },
}

const MODULE_README = (id: string) => `# Module \`${id}\`

Develop the module inside this host application, then distribute it as a signed package.

\`\`\`bash
bun fellow make:resource ${id}.item --fields title:string        # build it with the generators
bun fellow check --tests                                          # rules, types and tests
bun fellow module:keygen                                          # once: your publisher key pair (.fellow/keys)
bun fellow module:pack ${id} --sign .fellow/keys/publisher.key.pem
bun fellow module:publish dist/modules/${id}-0.1.0.tgz --registry local   # after \`fellow approve module.publish\`
\`\`\`

Consumers trust your public key (\`.fellow/trust/\`) and run \`bun fellow module:install ${id}\`.
See \`bun fellow docs publishing\`.
`

/** From the folder of the new application to its first screen: what `fellow new` prints, what its README shows and what `fellow_get_quickstart` answers. */
function firstCommands(name: string, template: TemplateName, frontend?: PageFrontend, blueprint?: StackBlueprint): string[] {
  const commands = blueprint
    ? [...blueprint.commands.setup, ...blueprint.commands.verify, ...blueprint.commands.run]
    : quickstartCommands(FELLOW_MANIFEST, template, name, frontend).commands.slice(1)
  return commands.filter((command) => !command.startsWith('cd '))
}

const ABOUT_COMMANDS: [start: string, about: string][] = [
  ['docker compose up', 'PostgreSQL 19 on this computer; to use yours, see .env'],
  ['bun fellow doctor', 'says what is missing'],
  ['bun fellow migrate', 'creates the tables'],
  ['bun fellow tenant:create', 'the first tenant'],
  ['bun modules/accounts/seed.ts', 'who signs in, at /login: shows the password once'],
  ['bun fellow apikey:create', 'a key of that tenant: shows it once, with a request to try'],
  ['bun fellow check', 'architecture rules, types, linter and tests'],
  ['bun fellow dev', 'http://localhost:3000'],
  ['bun fellow work', 'jobs, workflows and schedules, in another terminal'],
]

/** The first steps as the README shows them. */
function firstStepsText(commands: string[]): string {
  const lines = commands
    // `fellow new` wrote what these write.
    .filter((command) => command !== 'bun fellow types')
    .map((command) => {
      const about = ABOUT_COMMANDS.find(([start]) => command.startsWith(start))?.[1]
      return about ? `${command.padEnd(28)} # ${about}` : command
    })
  return [
    '```bash',
    ...lines,
    '```',
    ...(commands.some((command) => command.endsWith(' accounts.operator'))
      ? ['', 'The role `accounts.operator` opens the operations dashboard, at `/__fellow/ops`: it is for who runs the installation, and not for who manages a tenant.']
      : []),
    '',
    'Before each commit, `bun run check`: it is what the CI runs.',
  ].join('\n')
}

/** Files of a template. Later entries replace earlier ones with the same path. */
export function templateFiles(
  name: string,
  template: TemplateName,
  options: { workspace: boolean; module?: string; root: string; blueprint?: StackBlueprint; assistants?: StackAssistant[]; locale?: UiLocale; frontend?: PageFrontend },
): { files: PlannedFile[]; notes: Diagnostic[] } {
  const notes: Diagnostic[] = []
  const bp = options.blueprint
  const locale: UiLocale = options.locale ?? 'en'
  const frontend: PageFrontend = options.frontend ?? (bp?.answers.frontend === 'react' ? 'react' : 'vue')
  const version = options.workspace ? 'workspace:*' : FELLOW_RANGE

  const base =
    template === 'astro'
      ? astroFiles(name, options.workspace, Boolean(bp?.answers.ask))
      : template === 'api'
        ? apiFiles(name, options.workspace, !bp || (bp.answers.auth === 'bearer' && bp.answers.database === 'postgres'))
        : frontend === 'react'
          ? reactFiles(name, options.workspace, Boolean(bp?.answers.ask), locale)
          : appFiles(name, options.workspace, locale)

  const files = new Map(base.map((file) => [file.path, file]))
  const add = (entries: PlannedFile[]) => entries.forEach((file) => files.set(file.path, { path: file.path, content: file.content }))
  // Every page links an icon in public/, so a new app makes no 404 request for /favicon.ico. Replace it with your own.
  const pageFiles = [...files.keys()].filter((path) => /\.(html|astro)$/.test(path))
  if (pageFiles.length > 0) {
    files.set('public/favicon.svg', { path: 'public/favicon.svg', content: readFileSync(join(import.meta.dir, 'assets/favicon.svg'), 'utf8') })
    for (const path of pageFiles) {
      files.set(path, { path, content: files.get(path)!.content.replace(/^(\s*)(<title>.*<\/title>)\n/m, '$1$2\n$1<link rel="icon" type="image/svg+xml" href="/favicon.svg" />\n') })
    }
  }
  if (locale !== 'en' && files.has('index.html')) {
    const html = files.get('index.html')!
    files.set('index.html', { path: 'index.html', content: html.content.replace('<html lang="en">', `<html lang="${locale}">`) })
  }

  if (template === 'saas' && (!bp || bp.answers.auth === 'sessions')) {
    add(authFiles({ root: options.root, frontend, locale }, notes).map((file) => ({ ...file, content: file.content.replace('__RANGE__', FELLOW_RANGE) })))
    if (frontend === 'react') files.set('.env.example', { path: '.env.example', content: POSTGRES_ENV_EXAMPLE(name) })
    files.set('app.ts', { path: 'app.ts', content: appFile({ activation: true, sessions: true, dashboard: true, loginPath: '/login' }) })
  }
  if (template === 'module') {
    const id = options.module ?? name.replaceAll('-', '_')
    if (frontend === 'react') {
      files.set('.env.example', { path: '.env.example', content: POSTGRES_ENV_EXAMPLE(name) })
      files.set('app.ts', { path: 'app.ts', content: appFile() })
    }
    add(moduleFiles(id, `${id} module.`))
    add([
      { path: `modules/${id}/README.md`, content: MODULE_README(id) },
      { path: 'fellow.json', content: `${JSON.stringify({ registries: { local: './registry' } }, null, 2)}\n` },
    ])
  }

  // Generate lean, stack-tailored AI instruction files (CLAUDE.md, AGENTS.md, QWEN.md, GEMINI.md)
  // plus the 5-layer .agents/ architecture (scoped rules, skills, subagents, deterministic hooks).
  const effectiveBlueprint =
    bp ??
    planStack({
      answers: defaultAnswersForTemplate(name, template, frontend, options.assistants),
      useDefaults: true,
    }).blueprint!
  add(renderInstructionFiles(effectiveBlueprint, { recorded: !!bp }))
  if (!bp) add(renderDockerFiles(effectiveBlueprint))
  if (effectiveBlueprint.answers.assistants.length > 0) {
    add(renderAgentLayer(effectiveBlueprint, { gate: true }))
  }

  if (bp) {
    // Sync @fellowframework/ask and deploy scripts into package.json when specified in the blueprint.
    const pkgFile = files.get('package.json')
    if (pkgFile && (bp.answers.ask || template !== 'astro')) {
      const pkg = JSON.parse(pkgFile.content) as { name?: string; dependencies?: Record<string, string>; scripts?: Record<string, string> }
      if (bp.answers.ask) pkg.dependencies = { ...(pkg.dependencies ?? {}), '@fellowframework/ask': version }
      if (template !== 'astro' && pkg.scripts) {
        const executable = (pkg.name ?? name).replace(/[^\w.-]/g, '-') || 'fellow-app'
        if (bp.deploy.target === 'bun-server') {
          pkg.scripts.build = 'fellow build --profile production'
          pkg.scripts.start = 'bun .output/server/index.mjs'
        } else if (bp.deploy.target === 'compiled-binary') {
          pkg.scripts.build = 'fellow build --profile compiled'
          pkg.scripts.start = `./.output/compiled/${executable}`
        } else if (bp.deploy.target === 'aot-binary') {
          pkg.scripts.build = 'fellow build'
          pkg.scripts.start = `./.output/aot/${executable}`
        }
      }
      files.set('package.json', { path: 'package.json', content: `${JSON.stringify(pkg, null, 2)}\n` })
    }

    if (template !== 'astro') {
      // Include accounts module when session auth was requested on web, react or api templates.
      if (bp.answers.auth === 'sessions' && !files.has('modules/accounts/module.ts')) {
        add(authFiles({ root: options.root, frontend, locale, headless: template === 'api' }, notes).map((file) => ({ ...file, content: file.content.replace('__RANGE__', FELLOW_RANGE) })))
      }
      // Include OIDC PKCE module when external SSO (auth: 'oidc') was selected.
      if (bp.answers.auth === 'oidc' && !files.has('modules/oidc/module.ts')) {
        add(oidcAuthFiles().map((file) => ({ ...file, content: file.content.replace('__RANGE__', FELLOW_RANGE) })))
      }
      files.set('app.ts', { path: 'app.ts', content: renderAppTs(bp) })
      files.set('.env.example', { path: '.env.example', content: renderEnvExample(bp) })
    } else if (bp.env.length > 0) {
      files.set('.env.example', { path: '.env.example', content: renderEnvExample(bp) })
    }

    add([
      { path: STACK_BLUEPRINT_FILE, content: `${JSON.stringify(bp, null, 2)}\n` },
      { path: 'docs/adr/0001-stack.md', content: renderStackAdr(bp) },
      ...renderDockerFiles(bp),
    ])
  }

  const readme = files.get('README.md')!
  add([{ path: 'README.md', content: readme.content.replace('{{first-steps}}', () => firstStepsText(firstCommands(name, template, options.frontend, bp))) }])

  if (template !== 'astro') {
    add([{ path: 'app.ts', content: withAppTypes(files.get('app.ts')!.content) }])
    add(withContracts(options.root, [...files.values()]))
  }
  // Inside a repository, GitHub reads the workflow at the top: `fellow make:ci` writes it there, in the next steps.
  const inside = folderInRepository(options.root) !== ''
  for (const file of ciFiles(options.root, { aot: true, astro: template === 'astro', react: frontend === 'react', extensions: bp?.answers.pgvector ? ['vector'] : [], owner: true })) {
    if (!inside || file.path === 'bunfig.toml') files.set(file.path, file)
  }

  return { files: [...files.values()], notes }
}

/**
 * Runs with the application able to load before `bun install`: the core this CLI uses stands in for the one it will
 * have. Nothing stays behind.
 */
async function withCore<T>(root: string, run: () => Promise<T>): Promise<T> {
  let installed = false
  try {
    Bun.resolveSync('@fellowframework/core', root)
    installed = true
  } catch {}
  if (installed) return run()
  const link = join(root, 'node_modules', '@fellowframework', 'core')
  const made = mkdirSync(dirname(link), { recursive: true })
  symlinkSync(dirname(Bun.resolveSync('@fellowframework/core/package.json', import.meta.dir)), link, 'junction')
  try {
    return await run()
  } finally {
    unlinkSync(link)
    // Only the folders made here, and only while empty.
    if (made) for (const dir of [dirname(link), join(root, 'node_modules')]) if (dir.startsWith(made)) rmdirSync(dir)
  }
}

export const scaffoldCommands: Command[] = [
  {
    name: 'new',
    summary: 'Create a new Fellow application.',
    usage: 'fellow new <name> [--template web|saas|astro|api|module] [--frontend vue|react] [--stack <file-or-json>] [--locale en|pt-BR|es] [--assistants claude,codex,qwen,gemini] [--module <id>] [--dir <path>]',
    options: [
      { name: 'template', type: 'string', description: `Application template: ${Object.keys(TEMPLATES).join(', ')} (shorthands: vue, react). Default: web (or inferred from --stack).` },
      { name: 'frontend', type: 'string', description: 'Front-end adapter for web, saas and module templates: vue (default) or react.' },
      { name: 'stack', type: 'string', description: 'Path to a blueprint JSON file (from `fellow stack --write`) or inline StackAnswers JSON.' },
      { name: 'locale', type: 'string', description: 'UI language for generated pages: en (default), pt-BR, or es.' },
      { name: 'assistants', type: 'string', description: 'AI coding assistants to generate instruction files for: claude,codex,qwen,gemini, all, or none.' },
      { name: 'module', type: 'string', description: 'Module id for --template module. Default: the application name.' },
      { name: 'dir', type: 'string', description: 'Target directory. Default: ./<name>.' },
      { name: 'workspace', type: 'boolean', description: 'Depend on Fellow through workspace:* (developing Fellow itself).' },
      { name: 'dry-run', type: 'boolean', description: 'Show the plan without writing files.' },
      { name: 'force', type: 'boolean', description: 'Overwrite existing files.' },
    ],
    mutates: true,
    async run(context) {
      const name = requireArg(context, 0, 'name')
      assertIdentifier(name.replaceAll('-', '_'), 'Application name')
      const root = resolve(String(context.flags.dir ?? name))
      if (existsSync(root) && readdirSync(root).length > 0 && !context.flags.force && !existsSync(join(root, 'index.html'))) {
        throw new UsageError(`Directory ${root} is not empty. Use --force to scaffold into it.`)
      }

      const locale = context.flags.locale ? detectLocale(root, String(context.flags.locale)) : 'en'
      const explicitAssistants = parseAssistantsFlag(context.flags.assistants)
      const activeAssistants = explicitAssistants ?? detectActiveAssistants()

      let blueprint: StackBlueprint | undefined
      let ignored: Diagnostic[] = []
      if (context.flags.stack) {
        const { answers, unknown } = loadStackInput(String(context.flags.stack), process.cwd())
        const assistants = explicitAssistants ?? answers.assistants ?? activeAssistants
        const planned = planStack({
          answers: { ...answers, projectName: name.replaceAll('_', '-'), ...(assistants !== undefined ? { assistants } : {}) },
          unknown,
          useDefaults: true,
        })
        if (planned.status === 'invalid' || !planned.blueprint) {
          return {
            exitCode: EXIT.FAILED,
            data: planned,
            diagnostics: planned.diagnostics,
            text: renderDiagnostics(planned.diagnostics),
          }
        }
        blueprint = planned.blueprint
        ignored = planned.diagnostics.filter((diagnostic) => diagnostic.id === 'FW-STACK-008')
      }

      const rawTemplate = context.flags.template !== undefined ? String(context.flags.template) : undefined
      const rawFrontend = context.flags.frontend !== undefined ? String(context.flags.frontend) : undefined
      if (rawFrontend !== undefined && !(PAGE_FRONTENDS as readonly string[]).includes(rawFrontend)) {
        throw new UsageError(`Unknown frontend "${rawFrontend}". Front ends: ${PAGE_FRONTENDS.join(', ')}.`)
      }
      const alias = rawTemplate ? TEMPLATE_ALIASES[rawTemplate] : undefined
      if (alias && rawFrontend && rawFrontend !== alias.frontend) {
        throw new UsageError(`Conflicting options: --template ${rawTemplate} implies --frontend ${alias.frontend}, cannot combine with --frontend ${rawFrontend}.`)
      }
      const template = (alias ? alias.template : (rawTemplate ?? blueprint?.template ?? 'web')) as TemplateName
      if (!(template in TEMPLATES)) {
        throw new UsageError(`Unknown template "${template}". Templates: ${Object.entries(TEMPLATES).map(([key, value]) => `${key} (${value})`).join('; ')}`)
      }
      const hasPages = template === 'web' || template === 'saas' || template === 'module'
      if (rawFrontend && !hasPages) {
        throw new UsageError(template === 'api' ? 'Template "api" has no front end (omit --frontend).' : 'Template "astro" uses Astro (omit --frontend).')
      }
      const frontend: PageFrontend | undefined = hasPages
        ? ((rawFrontend as PageFrontend | undefined) ?? alias?.frontend ?? (blueprint?.answers.frontend === 'react' ? 'react' : 'vue'))
        : undefined
      const moduleId = context.flags.module ? assertIdentifier(String(context.flags.module), 'Module') : undefined
      if (template === 'module' && !moduleId) assertIdentifier(name.replaceAll('-', '_'), 'Module')

      const { files, notes } = templateFiles(name, template, {
        workspace: !!context.flags.workspace,
        module: moduleId,
        root,
        blueprint,
        assistants: activeAssistants,
        locale,
        frontend,
      })
      const result = executePlan({ ...context, root }, files, [...ignored, ...notes])

      let types = false
      if (result.exitCode === 0 && !context.flags['dry-run'] && template !== 'astro') {
        try {
          const project = await withCore(root, () => loadProject(root))
          if (project.diagnostics.length === 0) {
            if (template !== 'api') types = !!writeClientTypes({ ...context, root }, project)
            // The starting point: from here on, code that gives more access than the template waits for a person.
            startAccess(project, 'fellow new', `What the template "${template}" gives`)
          }
        } catch {
          // It does not load here: `bun fellow types` (or `fellow dev`) writes the client later, and a person approves the access.
        }
      }

      const nextSteps = [`cd ${root}`, ...firstCommands(name, template, frontend, blueprint).filter((command) => command !== 'bun fellow types')]
      if (frontend && !types) nextSteps.splice(2, 0, 'bun fellow types')
      if (folderInRepository(root)) nextSteps.push('bun fellow make:ci')

      return {
        ...result,
        data: { ...(result.data as object), root, template, ...(frontend ? { frontend } : {}), next: nextSteps, ...(blueprint ? { stack: blueprint } : {}) },
        text: `${result.text}\n\nNext:\n${nextSteps.map((line) => `  ${line}`).join('\n')}`,
      }
    },
  },
]
