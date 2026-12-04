import { existsSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { Diagnostic } from '@fellowframework/core'
import { DEFAULT_APP, authFiles } from './generators-app'
import { FELLOW_RANGE, moduleFiles } from './generators'
import { assertIdentifier } from './names'
import { executePlan, type PlannedFile } from './plan'
import { UsageError, requireArg, type Command } from './runtime'
import { loadProject } from '@fellowframework/core/project'
import { writeClientTypes } from './commands'
import { MCP_CONFIG, MCP_CONFIG_FILE } from './agent/mcp-config'

const AGENTS = (name: string) => `# ${name} — guide for coding agents

This is a [Fellow Framework](https://fellow.run) application (Nitro + Bun + Vue + PostgreSQL).
Do not guess conventions: ask the CLI. Every command accepts \`--json\` and has stable exit codes.

## Start here

\`\`\`bash
bun fellow help --json                       # every command, argument and option
bun fellow intel --json                      # map of the app: modules, routes, schemas, permissions, tables, tests
bun fellow context "<terms>" --pack --json   # minimal context for a task, with file and line origins
bun fellow docs agents                       # how tasks, evidence and approvals work
bun fellow skills                            # official workflows (fellow-feature, fellow-fix, ...)
\`\`\`

An MCP server with the same operations: \`bun fellow mcp\` (stdio), already declared in \`.mcp.json\` for clients that read it.

## Workflow for any change (skill \`fellow-feature\`)

1. \`bun fellow task:new "<request>"\` — records a baseline and writes \`.fellow/tasks/<id>/plan.json\` with relevant context.
2. Fill in the plan: requirements, ambiguities (ask, then record the answer), scope, acceptance criteria with the tests that prove them. \`bun fellow task:check <id>\` until it is valid.
3. Generate, do not hand-write boilerplate: \`bun fellow make:resource <module>.<entity> --fields ... --dry-run\`, review, then run without \`--dry-run\`.
4. Business rules go in \`modules/<module>/services\`. Routes stay thin. Write the tests named in the plan, including negative cases.
5. \`bun fellow migrate\`, \`bun fellow fix --dry-run\`, \`bun fellow check --tests\`. Fix every error diagnostic.
6. \`bun fellow task:evidence <id>\` — report its status and \`evidence.md\`. A task is not done because code was written.

## Rules the validator enforces

- A module owns its tables (\`<module>_\` prefix) and migrations. Never query another module's tables.
- Import other modules only through \`modules/<id>/public.ts\`, and declare the dependency in the manifest.
- Every route declares \`access\` (a permission, \`'authenticated'\` or \`'public'\`), \`tenant\`, input schemas and an \`output\` schema.
- Tables with \`tenant_id\` must enable and force row-level security.
- Applied migrations are immutable. Destructive migrations need human approval (\`--allow-destructive\`).
- Pages (\`definePage\`) declare a \`props\` schema; their component lives in \`modules/<module>/pages/\`.
- Vue components never import server code; share schemas through \`@fellowframework/core/contracts\`.
- Roles and permissions are declared in the manifest; per-record rules go in policies (\`make:policy\`).
- The UI calls routes only through \`api\` from \`src/fellow.gen.ts\` (regenerate with \`bun fellow types\`).
- Keep behaviour local and explicit: small single-purpose files, no decorators or DI containers, no barrels outside \`public.ts\`, every service reached by a test (\`bun fellow docs principles\`).

## Requires human approval

A person records approvals with \`fellow approve\`; never try to approve or work around it.

Destructive data or schema changes, authentication/authorization changes, production deploys,
cross-tenant operations and anything touching secrets. Stop and ask.
`

function appFiles(name: string, workspace: boolean): PlannedFile[] {
  const version = workspace ? 'workspace:*' : FELLOW_RANGE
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
            start: 'bun .output/server/index.mjs',
            test: 'fellow test',
            check: 'fellow check --tests',
            fellow: 'fellow',
          },
          dependencies: { '@fellowframework/core': version, '@fellowframework/vue': version, '@inertiajs/vue3': '^3.11.0', vue: '^3.5.0' },
          devDependencies: {
            '@fellowframework/build': version,
            '@fellowframework/cli': version,
            '@types/bun': 'latest',
            nitro: '3.0.261103-rc',
            typescript: '^5.9.0',
          },
          engines: { bun: '>=1.4.4' },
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
    {
      path: '.env.example',
      content: `# PostgreSQL connection. Use a role that is NOT a superuser, otherwise row-level security is bypassed.
DATABASE_URL=postgres://${name}:${name}@localhost:5432/${name}

# Secret used to sign access tokens. At least 32 characters. Generate with: openssl rand -hex 32
FELLOW_SECRET=
`,
    },
    { path: '.gitignore', content: 'node_modules\n.output\n.nitro\ndist\n.env\nstorage\npublic/_fellow\n# Keep task plans, evidence and approvals; ignore logs and caches.\n.fellow/*\n!.fellow/tasks/\n!.fellow/approvals.json\n!.fellow/trust/\n' },
    { path: 'AGENTS.md', content: AGENTS(name) },
    { path: MCP_CONFIG_FILE, content: MCP_CONFIG },
    {
      path: 'README.md',
      content: `# ${name}

Built with [Fellow Framework](https://fellow.run).

\`\`\`bash
bun install
cp .env.example .env        # set DATABASE_URL and FELLOW_SECRET
bun fellow doctor           # verify the environment
bun fellow migrate          # apply migrations
bun fellow dev              # start the dev server
bun fellow check --tests    # architecture rules, types and tests
\`\`\`

Create your first module:

\`\`\`bash
bun fellow make:module tasks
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

createFellowApp({
  pages,
  title: (title) => (title ? \`\${title} · ${name}\` : '${name}'),
})
`,
    },
    { path: 'app.ts', content: DEFAULT_APP },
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
    <p>Fellow Framework is running. Pages live in <code>modules/*/pages</code>, contracts in <code>modules/*/routes</code>.</p>
    <p v-if="auth">Signed in as {{ auth.name ?? auth.subject }}.</p>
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
    { path: 'src/env.d.ts', content: `declare module '*.vue' {\n  import type { DefineComponent } from 'vue'\n  const component: DefineComponent<any, any, any>\n  export default component\n}\n` },
  ]
}

/** Application templates. Each is the base app plus the output of the generators it names. */
export const TEMPLATES = {
  web: 'Vue application with a home module (the default).',
  saas: 'Multi-tenant SaaS: web plus the accounts module (users, memberships, sign-in) and per-tenant module activation.',
  module: 'Module authoring: web plus a module skeleton ready to be tested, packed, signed and published to a registry.',
} as const
export type TemplateName = keyof typeof TEMPLATES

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

/** Files of a template. Later entries replace earlier ones with the same path. */
export function templateFiles(name: string, template: TemplateName, options: { workspace: boolean; module?: string; root: string }): { files: PlannedFile[]; notes: Diagnostic[] } {
  const notes: Diagnostic[] = []
  const files = new Map(appFiles(name, options.workspace).map((file) => [file.path, file]))
  const add = (entries: PlannedFile[]) => entries.forEach((file) => files.set(file.path, { path: file.path, content: file.content }))
  if (template === 'saas') {
    add(authFiles({ root: options.root }, notes).map((file) => ({ ...file, content: file.content.replace('__RANGE__', FELLOW_RANGE) })))
    const app = files.get('app.ts')!
    files.set('app.ts', { path: 'app.ts', content: app.content.replace(/\n\}\)\n$/, "\n  // Non-core modules serve only tenants where they are active: `fellow module:activate <id> --tenant <t>`.\n  moduleActivation: true,\n})\n") })
  }
  if (template === 'module') {
    const id = options.module ?? name.replaceAll('-', '_')
    add(moduleFiles(id, `${id} module.`))
    add([
      { path: `modules/${id}/README.md`, content: MODULE_README(id) },
      { path: 'fellow.json', content: `${JSON.stringify({ registries: { local: './registry' } }, null, 2)}\n` },
    ])
  }
  return { files: [...files.values()], notes }
}

export const scaffoldCommands: Command[] = [
  {
    name: 'new',
    summary: 'Create a new Fellow application.',
    usage: 'fellow new <name> [--template web|saas|module] [--module <id>] [--dir <path>]',
    options: [
      { name: 'template', type: 'string', description: `Application template: ${Object.keys(TEMPLATES).join(', ')}. Default: web.` },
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
      const template = String(context.flags.template ?? 'web') as TemplateName
      if (!(template in TEMPLATES)) throw new UsageError(`Unknown template "${template}". Templates: ${Object.entries(TEMPLATES).map(([key, value]) => `${key} (${value})`).join('; ')}`)
      const moduleId = context.flags.module ? assertIdentifier(String(context.flags.module), 'Module') : undefined
      if (template === 'module' && !moduleId) assertIdentifier(name.replaceAll('-', '_'), 'Module')
      const { files, notes } = templateFiles(name, template, { workspace: !!context.flags.workspace, module: moduleId, root })
      const result = executePlan({ ...context, root }, files, notes)
      // The typed client needs the modules to load, which needs @fellowframework/core: possible once dependencies resolve.
      let types = false
      if (result.exitCode === 0 && !context.flags['dry-run']) {
        try {
          const project = await loadProject(root)
          if (project.diagnostics.length === 0) types = !!writeClientTypes({ ...context, root }, project)
        } catch {
          // Dependencies not installed yet: `bun fellow types` (or `fellow dev`) generates it later.
        }
      }
      return {
        ...result,
        data: { ...(result.data as object), root, template },
        text: `${result.text}\n\nNext:\n  cd ${root}\n  bun install\n${types ? '' : '  bun fellow types\n'}  cp .env.example .env\n  bun fellow doctor`,
      }
    },
  },
]
