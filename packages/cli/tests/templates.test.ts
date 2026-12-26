import { afterAll, expect, test } from 'bun:test'
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { loadProject } from '@fellowframework/core/project'
import { fileDigest, recordApproval } from '../src/agent/approvals'
import { whatIsOff } from '../src/off'

const base = join(import.meta.dir, `.tmp-tpl-${process.pid}`)
const bin = join(import.meta.dir, '../src/bin.ts')
// A `--workspace` app depends on Fellow through workspace:*. examples/records declares the same dependency set, so
// its installed node_modules stands in for `bun install` (the scaffolded app lives outside the workspace globs).
const installed = join(import.meta.dir, '../../../examples/records/node_modules')
const reactInstalled = join(import.meta.dir, '../../../packages/react/node_modules')
const reactPkg = join(import.meta.dir, '../../../packages/react')

/** Builds an offline node_modules directory combining workspace packages with packages/react's React 19 + Inertia deps. */
function linkReactModules(targetDir: string) {
  const nm = join(targetDir, 'node_modules')
  mkdirSync(join(nm, '@fellowframework'), { recursive: true })
  mkdirSync(join(nm, '@types'), { recursive: true })
  for (const entry of readdirSync(installed)) {
    if (entry === '@fellowframework' || entry === '@types') continue
    symlinkSync(join(installed, entry), join(nm, entry), 'dir')
  }
  for (const entry of readdirSync(join(installed, '@fellowframework'))) {
    symlinkSync(join(installed, '@fellowframework', entry), join(nm, '@fellowframework', entry), 'dir')
  }
  symlinkSync(reactPkg, join(nm, '@fellowframework', 'react'), 'dir')
  for (const entry of readdirSync(join(installed, '@types'))) {
    symlinkSync(join(installed, '@types', entry), join(nm, '@types', entry), 'dir')
  }
  for (const entry of readdirSync(reactInstalled)) {
    if (entry === '@fellowframework' || entry === '@types') continue
    if (!existsSync(join(nm, entry))) symlinkSync(join(reactInstalled, entry), join(nm, entry), 'dir')
  }
  if (existsSync(join(reactInstalled, '@types'))) {
    for (const entry of readdirSync(join(reactInstalled, '@types'))) {
      if (!existsSync(join(nm, '@types', entry))) symlinkSync(join(reactInstalled, '@types', entry), join(nm, '@types', entry), 'dir')
    }
  }
}

async function fellowWithEnv(cwd: string | null, extraEnv: Record<string, string | undefined>, ...args: string[]) {
  const env: Record<string, string | undefined> = { ...process.env, FELLOW_NO_LOG: '1' }
  for (const key of ['DATABASE_URL', 'FELLOW_SECRET', 'CLAUDECODE', 'CLAUDE_CODE', 'CLAUDE_CODE_ENTRYPOINT', 'CODEX_CLI', 'CODEX_SANDBOX', 'OPENAI_CODEX', 'QWEN_CODE', 'QWEN_CLI', 'GEMINI_CLI', 'ANTIGRAVITY_AGENT', 'ANTIGRAVITY_CLI', 'ANTIGRAVITY']) {
    delete env[key]
  }
  Object.assign(env, extraEnv)
  const child = Bun.spawn(['bun', bin, ...args, '--json', ...(cwd ? ['--cwd', cwd] : [])], { cwd: import.meta.dir, stdout: 'pipe', stderr: 'pipe', env })
  const stdout = await new Response(child.stdout).text()
  const exitCode = await child.exited
  return { exitCode, result: JSON.parse(stdout) as { ok: boolean; data: any; diagnostics: { id: string; severity: string; message: string; file?: string }[] } }
}

const fellow = (cwd: string | null, ...args: string[]) => fellowWithEnv(cwd, {}, ...args)
/** `fellow new` writes no workflow inside a repository, as this one: GitHub reads the ones at the top. */
async function ownRepository(dir: string) {
  Bun.spawnSync(['git', 'init', '-q', dir])
  expect((await fellow(dir, 'make:ci')).exitCode).toBe(0)
}

afterAll(() => rmSync(base, { recursive: true, force: true }))

test('every template scaffolds an application that passes check (rules and types)', async () => {
  expect((await fellow(null, 'new', 'x', '--template', 'nope', '--dir', join(base, 'nope'))).exitCode).toBe(2)
  expect((await fellow(null, 'new', 'x', '--frontend', 'svelte', '--dir', join(base, 'bad-fe'))).exitCode).toBe(2)
  expect((await fellow(null, 'new', 'x', '--template', 'react', '--frontend', 'vue', '--dir', join(base, 'conflict-fe'))).exitCode).toBe(2)
  expect((await fellow(null, 'new', 'x', '--template', 'api', '--frontend', 'react', '--dir', join(base, 'api-fe'))).exitCode).toBe(2)
  expect((await fellow(null, 'new', 'x', '--template', 'astro', '--frontend', 'vue', '--dir', join(base, 'astro-fe'))).exitCode).toBe(2)
  for (const template of ['web', 'saas', 'module']) {
    const dir = join(base, template)
    const created = await fellow(null, 'new', `demo_${template}`, '--template', template, '--workspace', '--dir', dir)
    expect(created.exitCode).toBe(0)
    expect(existsSync(join(dir, 'src/fellow.gen.ts'))).toBe(true)
    expect(existsSync(join(dir, 'vite.config.ts'))).toBe(false)
    expect(readFileSync(join(dir, 'package.json'), 'utf8')).not.toContain('vite')
    symlinkSync(installed, join(dir, 'node_modules'), 'dir')
    const check = await fellow(dir, 'check')
    expect({ template, diagnostics: check.result.diagnostics }).toEqual({ template, diagnostics: [] })
  }
  // The scaffolded app builds with @fellowframework/build + Bun AOT by default (no Vite).
  const built = await fellow(join(base, 'web'), 'build')
  expect({ exitCode: built.exitCode, diagnostics: built.result.diagnostics }).toEqual({ exitCode: 0, diagnostics: [] })
  expect(built.result.data.profile).toBe('aot')
  expect(existsSync(join(base, 'web/.output/aot/demo_web'))).toBe(true)
  expect(existsSync(join(base, 'web/.output/aot/public'))).toBe(true)
  expect(existsSync(join(base, 'web/.output/server/index.mjs'))).toBe(true)
  expect(JSON.parse(readFileSync(join(base, 'web/package.json'), 'utf8')).scripts.start).toBe('./.output/aot/demo_web')
  expect(readFileSync(join(base, 'web/.fellow/shell.html'), 'utf8')).toMatch(/\/_fellow\/main-\w+\.js/)
  expect(existsSync(join(base, 'web/CLAUDE.md'))).toBe(true)
  expect(existsSync(join(base, 'saas/modules/accounts/module.ts'))).toBe(true)
  expect(readFileSync(join(base, 'saas/app.ts'), 'utf8')).toContain('moduleActivation: true')

  // Headless API template: no Vue, no index.html, and an AOT build with its keys approved.
  const apiDir = join(base, 'api')
  const createdApi = await fellow(null, 'new', 'demo_api', '--template', 'api', '--workspace', '--dir', apiDir)
  expect(createdApi.exitCode).toBe(0)
  expect(existsSync(join(apiDir, 'index.html'))).toBe(false)
  expect(existsSync(join(apiDir, 'src/fellow.gen.ts'))).toBe(false)
  expect(existsSync(join(apiDir, 'CLAUDE.md'))).toBe(true)
  expect(readFileSync(join(apiDir, 'package.json'), 'utf8')).not.toContain('@fellowframework/vue')
  expect(JSON.parse(readFileSync(join(apiDir, 'package.json'), 'utf8')).scripts.start).toBe('./.output/aot/demo_api')
  expect(readFileSync(join(apiDir, 'app.ts'), 'utf8')).toContain('bearer: [apiKeyBearer({ permissionsOnly: true })],')
  expect(readFileSync(join(apiDir, 'app.ts'), 'utf8')).toContain('middleware: [rateLimit({ limit: 120, window: 60 })],')
  symlinkSync(installed, join(apiDir, 'node_modules'), 'dir')
  const apiCheck = await fellow(apiDir, 'check')
  expect({ exitCode: apiCheck.exitCode, diagnostics: apiCheck.result.diagnostics }).toEqual({ exitCode: 0, diagnostics: [] })
  // People may sign in there too: the module comes without the page of the login, and the keys stay.
  const signIn = await fellow(apiDir, 'make:auth', '--dry-run')
  const planned = signIn.result.data.steps.map(({ path }: { path: string }) => path) as string[]
  expect({ exitCode: signIn.exitCode, session: planned.includes('modules/accounts/routes/session.create.ts'), pages: planned.filter((path) => /login/i.test(path)) }).toEqual({ exitCode: 0, session: true, pages: [] })
  const apiBuilt = await fellow(apiDir, 'build')
  expect({ exitCode: apiBuilt.exitCode, diagnostics: apiBuilt.result.diagnostics }).toEqual({ exitCode: 0, diagnostics: [] })
  expect(apiBuilt.result.data.profile).toBe('aot')
  expect(existsSync(join(apiDir, '.output/aot/demo_api'))).toBe(true)
  expect(existsSync(join(apiDir, '.output/server/index.mjs'))).toBe(true)
  // --target without --profile refuses cleanly because AOT only builds for its own platform.
  expect((await fellow(apiDir, 'build', '--target', 'bun-linux-arm64')).exitCode).toBe(2)

  // The same without a database, which a stack asks for: check, its tests and doctor need nothing else.
  const statelessDir = join(base, 'stateless')
  expect((await fellow(null, 'new', 'stateless', '--stack', '{"kind":"api","database":"none"}', '--workspace', '--dir', statelessDir)).exitCode).toBe(0)
  expect(readFileSync(join(statelessDir, 'app.ts'), 'utf8')).not.toContain('apiKeyBearer')
  expect(existsSync(join(statelessDir, 'modules/health/routes/whoami.get.ts'))).toBe(false)
  symlinkSync(installed, join(statelessDir, 'node_modules'), 'dir')
  const statelessCheck = await fellow(statelessDir, 'check', '--tests')
  expect({ exitCode: statelessCheck.exitCode, diagnostics: statelessCheck.result.diagnostics }).toEqual({ exitCode: 0, diagnostics: [] })
  expect((await fellow(statelessDir, 'doctor')).exitCode).toBe(0)
  // Explicit --profile production skips executable compilation and keeps .output/.
  const apiProd = await fellow(statelessDir, 'build', '--profile', 'production')
  expect({ exitCode: apiProd.exitCode, profile: apiProd.result.data.profile }).toEqual({ exitCode: 0, profile: 'production' })

  // Astro template + --stack with @fellowframework/ask
  const astroDir = join(base, 'astro')
  const createdAstro = await fellow(
    null,
    'new',
    'demo_astro',
    '--stack',
    JSON.stringify({ kind: 'site', frontend: 'astro', database: 'none', ask: true, deploy: 'cloudflare-static' }),
    '--workspace',
    '--dir',
    astroDir,
  )
  expect(createdAstro.exitCode).toBe(0)
  expect(createdAstro.result.data.template).toBe('astro')
  expect(existsSync(join(astroDir, 'astro.config.ts'))).toBe(true)
  expect(existsSync(join(astroDir, '.fellow/stack.json'))).toBe(true)
  expect(existsSync(join(astroDir, 'docs/adr/0001-stack.md'))).toBe(true)
  expect(readFileSync(join(astroDir, 'src/pages/index.astro'), 'utf8')).toContain('<fellow-ask')
  expect(readFileSync(join(astroDir, 'package.json'), 'utf8')).toContain('@fellowframework/ask')
  // `.astro` files are type checked through TypeScript 7.1's content mapper.
  expect(JSON.parse(readFileSync(join(astroDir, 'package.json'), 'utf8')).devDependencies).toMatchObject({ typescript: '~7.1.2', '@astrojs/ts-content-mapper': expect.any(String) })
  expect(JSON.parse(readFileSync(join(astroDir, 'tsconfig.json'), 'utf8')).contentMappers).toEqual([{ package: '@astrojs/ts-content-mapper', extensions: ['.astro'] }])

  // React 19.3 + Inertia v3 (`--template react` shorthand maps to `template: 'web', frontend: 'react'`): zero Vue, typed api + lazy .tsx pages, passes validator, native `bun check`, tests and generators
  const reactDir = join(base, 'react')
  const createdReact = await fellow(null, 'new', 'demo_react', '--template', 'react', '--assistants', 'qwen', '--workspace', '--dir', reactDir)
  expect(createdReact.exitCode).toBe(0)
  expect(createdReact.result.data.template).toBe('web')
  expect(createdReact.result.data.frontend).toBe('react')
  expect(existsSync(join(reactDir, 'src/main.tsx'))).toBe(true)
  expect(existsSync(join(reactDir, 'modules/home/pages/Welcome.tsx'))).toBe(true)
  expect(existsSync(join(reactDir, 'modules/home/routes/welcome.page.ts'))).toBe(true)
  expect(existsSync(join(reactDir, 'QWEN.md'))).toBe(true)
  expect(existsSync(join(reactDir, 'CLAUDE.md'))).toBe(false)
  expect(existsSync(join(reactDir, 'AGENTS.md'))).toBe(false)
  expect(readFileSync(join(reactDir, 'package.json'), 'utf8')).toContain('@fellowframework/react')
  expect(readFileSync(join(reactDir, 'package.json'), 'utf8')).not.toContain('@fellowframework/vue')
  expect(readFileSync(join(reactDir, 'src/fellow.gen.ts'), 'utf8')).toContain("from '@fellowframework/react'")
  expect(readFileSync(join(reactDir, 'src/fellow.gen.ts'), 'utf8')).toContain('Welcome.tsx')

  // Whatever `fellow upgrade` says that a new project has on is on in all of them.
  for (const dir of ['web', 'saas', 'module', 'api', 'react', 'astro']) {
    await ownRepository(join(base, dir))
    expect({ dir, off: await whatIsOff(await loadProject(join(base, dir))) }).toEqual({ dir, off: [] })
  }
  expect(readFileSync(join(reactDir, 'src/fellow.gen.ts'), 'utf8')).toContain("'home.status.get'")
  linkReactModules(reactDir)
  const reactCheck = await fellow(reactDir, 'check', '--tests')
  expect({ exitCode: reactCheck.exitCode, diagnostics: reactCheck.result.diagnostics }).toEqual({ exitCode: 0, diagnostics: [] })
  const reactDoctor = await fellow(reactDir, 'doctor')
  expect(reactDoctor.exitCode).toBe(0)
  const madePage = await fellow(reactDir, 'make:page', 'home/About')
  expect(madePage.exitCode).toBe(0)
  expect(existsSync(join(reactDir, 'modules/home/pages/About.tsx'))).toBe(true)
  expect(readFileSync(join(reactDir, 'modules/home/pages/About.tsx'), 'utf8')).toContain("from '@fellowframework/react'")
  expect((await fellow(reactDir, 'types')).exitCode).toBe(0)
  const afterPageCheck = await fellow(reactDir, 'check', '--tests')
  expect({ exitCode: afterPageCheck.exitCode, diagnostics: afterPageCheck.result.diagnostics }).toEqual({ exitCode: 0, diagnostics: [] })
  // The generated page test still passes once app.ts redirects anonymous visits to a login page.
  const appFile = join(reactDir, 'app.ts')
  const appSource = readFileSync(appFile, 'utf8')
  expect(appSource).toContain('defineApp({')
  writeFileSync(appFile, appSource.replace('defineApp({', "defineApp({\n  loginPath: '/sign-in',"))
  const withLoginCheck = await fellow(reactDir, 'check', '--tests')
  expect({ exitCode: withLoginCheck.exitCode, diagnostics: withLoginCheck.result.diagnostics }).toEqual({ exitCode: 0, diagnostics: [] })
  writeFileSync(appFile, appSource)
  const devStatus = await fellow(reactDir, 'dev:status')
  expect(devStatus.exitCode).toBe(0)
  expect(devStatus.result.data.running).toBe(false)

  // Symmetric `--template vue` shorthand, plus `--template saas --frontend react` and `--template module --frontend react`.
  const vueAliasDir = join(base, 'vue-alias')
  const createdVueAlias = await fellow(null, 'new', 'demo_vue', '--template', 'vue', '--workspace', '--dir', vueAliasDir)
  expect(createdVueAlias.exitCode).toBe(0)
  expect(createdVueAlias.result.data).toMatchObject({ template: 'web', frontend: 'vue' })
  expect(readFileSync(join(vueAliasDir, 'package.json'), 'utf8')).toContain('@fellowframework/vue')

  const reactSaasDir = join(base, 'react-saas')
  const createdReactSaas = await fellow(null, 'new', 'demo_react_saas', '--template', 'saas', '--frontend', 'react', '--workspace', '--dir', reactSaasDir)
  expect(createdReactSaas.exitCode).toBe(0)
  expect(createdReactSaas.result.data).toMatchObject({ template: 'saas', frontend: 'react' })
  expect(existsSync(join(reactSaasDir, 'modules/accounts/pages/Login.tsx'))).toBe(true)
  expect(existsSync(join(reactSaasDir, 'modules/accounts/pages/Login.vue'))).toBe(false)
  expect(readFileSync(join(reactSaasDir, 'app.ts'), 'utf8')).toContain('moduleActivation: true')
  expect(readFileSync(join(reactSaasDir, '.env.example'), 'utf8')).toContain('DATABASE_URL=')
  expect(readFileSync(join(reactSaasDir, '.env.example'), 'utf8')).toContain('FELLOW_SECRET=')
  linkReactModules(reactSaasDir)
  const reactSaasCheck = await fellow(reactSaasDir, 'check')
  expect({ exitCode: reactSaasCheck.exitCode, diagnostics: reactSaasCheck.result.diagnostics }).toEqual({ exitCode: 0, diagnostics: [] })

  const reactModDir = join(base, 'react-module')
  const createdReactMod = await fellow(null, 'new', 'demo_react_mod', '--template', 'module', '--frontend', 'react', '--module', 'billing', '--workspace', '--dir', reactModDir)
  expect(createdReactMod.exitCode).toBe(0)
  expect(createdReactMod.result.data).toMatchObject({ template: 'module', frontend: 'react' })
  expect(existsSync(join(reactModDir, 'modules/billing/module.ts'))).toBe(true)
  expect(existsSync(join(reactModDir, 'src/main.tsx'))).toBe(true)
  // It has a database, and what a project with one is born with.
  expect(readFileSync(join(reactModDir, 'app.ts'), 'utf8')).toMatch(/atomicAudit: true,[\s\S]*tenancy: \{ verifyStatus: true \}/)
  linkReactModules(reactModDir)
  const reactModCheck = await fellow(reactModDir, 'check')
  expect({ exitCode: reactModCheck.exitCode, diagnostics: reactModCheck.result.diagnostics }).toEqual({ exitCode: 0, diagnostics: [] })

  // Auto-detection of active coding assistant from environment (e.g. QWEN_CODE=1 → QWEN.md, CLAUDECODE=1 → CLAUDE.md)
  const autoQwenDir = join(base, 'auto-qwen')
  expect((await fellowWithEnv(null, { QWEN_CODE: '1' }, 'new', 'auto_qwen', '--template', 'api', '--workspace', '--dir', autoQwenDir)).exitCode).toBe(0)
  expect(existsSync(join(autoQwenDir, 'QWEN.md'))).toBe(true)
  expect(existsSync(join(autoQwenDir, 'CLAUDE.md'))).toBe(false)
  expect(existsSync(join(autoQwenDir, '.agents/hooks.json'))).toBe(true)
  expect(existsSync(join(autoQwenDir, '.agents/rules/fellow-core.md'))).toBe(true)
  expect(existsSync(join(autoQwenDir, '.agents/agents/fellow-verifier.md'))).toBe(true)
  expect(existsSync(join(autoQwenDir, '.agents/skills/fellow-security/SKILL.md'))).toBe(true)
  const autoClaudeDir = join(base, 'auto-claude')
  expect((await fellowWithEnv(null, { CLAUDECODE: '1' }, 'new', 'auto_claude', '--template', 'api', '--workspace', '--dir', autoClaudeDir)).exitCode).toBe(0)
  expect(existsSync(join(autoClaudeDir, 'CLAUDE.md'))).toBe(true)
  expect(existsSync(join(autoClaudeDir, 'AGENTS.md'))).toBe(false)
  // --assistants none omits root instruction files and .agents/
  const noAgentsDir = join(base, 'no-agents')
  expect((await fellow(null, 'new', 'no_agents', '--template', 'api', '--assistants', 'none', '--workspace', '--dir', noAgentsDir)).exitCode).toBe(0)
  expect(existsSync(join(noAgentsDir, 'CLAUDE.md'))).toBe(false)
  expect(existsSync(join(noAgentsDir, '.agents'))).toBe(false)

  // --stack for multi-tenant SaaS with S3, Redis, SMTP, jobs and docker-compose passes check (rules + types)
  const saasStackDir = join(base, 'saas-stack')
  const createdSaasStack = await fellow(
    null,
    'new',
    'clinic',
    '--stack',
    JSON.stringify({
      kind: 'saas',
      frontend: 'vue',
      storage: 's3',
      cache: 'redis',
      notifications: ['smtp', 'database'],
      operations: ['jobs'],
      knowledge: 'docs+contracts',
      docker: true,
    }),
    '--workspace',
    '--dir',
    saasStackDir,
  )
  expect(createdSaasStack.exitCode).toBe(0)
  // Whichever way it is made, a new application has the same locks.
  const locks = ["approvals: ['auth.change', 'entitlement.change']", 'atomicAudit: true', 'session: { current: currentMembership }', "loginPath: '/login'", 'moduleActivation: true', 'verifyStatus: true']
  const saasApp = readFileSync(join(saasStackDir, 'app.ts'), 'utf8')
  expect(locks.filter((lock) => !saasApp.includes(lock))).toEqual([])
  expect(existsSync(join(saasStackDir, 'docker-compose.yml'))).toBe(true)
  expect(existsSync(join(saasStackDir, 'docker/postgres-init.sql'))).toBe(true)
  const compose = readFileSync(join(saasStackDir, 'docker-compose.yml'), 'utf8')
  const initSql = readFileSync(join(saasStackDir, 'docker/postgres-init.sql'), 'utf8')
  expect(compose).toContain('pgvector/pgvector:pg19')
  expect(compose).toContain('127.0.0.1:${POSTGRES_PORT:-5432}:5432')
  expect(compose).toContain('127.0.0.1:6379:6379')
  expect(compose).toContain('127.0.0.1:9000:9000')
  expect(compose).toContain('pgdata:/var/lib/postgresql\n')
  expect(compose).not.toContain('/var/lib/postgresql/data')
  // The example of the environment enters with the two roles that the container creates, and the owner is not the application.
  const owner = new URL(/^FELLOW_MIGRATE_DATABASE_URL=(.+)$/m.exec(readFileSync(join(saasStackDir, '.env.example'), 'utf8'))![1]!)
  expect(initSql).toContain(`CREATE ROLE "${owner.username}" LOGIN PASSWORD '${owner.password}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;`)
  expect(initSql).toContain(`CREATE ROLE "clinic" LOGIN PASSWORD 'clinic' NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;`)
  expect(initSql).toContain(`ALTER DATABASE "clinic" OWNER TO "${owner.username}";`)
  expect(initSql).toContain('CREATE EXTENSION IF NOT EXISTS vector;')
  expect(initSql).not.toContain('Identifier alias when connecting with underscores')
  expect(compose).toContain('valkey/valkey:9-alpine')
  expect(compose).toContain('minio/minio')
  expect(readFileSync(join(saasStackDir, '.env.example'), 'utf8')).toContain('FELLOW_STORAGE=s3')
  expect(readFileSync(join(saasStackDir, 'app.ts'), 'utf8')).toContain('configureNotifications')
  symlinkSync(installed, join(saasStackDir, 'node_modules'), 'dir')
  const saasStackCheck = await fellow(saasStackDir, 'check')
  expect({ exitCode: saasStackCheck.exitCode, diagnostics: saasStackCheck.result.diagnostics }).toEqual({ exitCode: 0, diagnostics: [] })

  // --stack with auth: 'oidc', pgvector: false and --locale pt-BR scaffolds localized Welcome, working modules/oidc with empty OIDC_CLIENT_SECRET, and postgres:19-alpine
  const oidcStackDir = join(base, 'oidc-stack')
  const createdOidcStack = await fellow(
    null,
    'new',
    'portal',
    '--stack',
    JSON.stringify({ kind: 'saas', frontend: 'react', auth: 'oidc', pgvector: false, docker: true }),
    '--locale',
    'pt-BR',
    '--workspace',
    '--dir',
    oidcStackDir,
  )
  expect(createdOidcStack.exitCode).toBe(0)
  expect(readFileSync(join(oidcStackDir, 'docker-compose.yml'), 'utf8')).toContain('postgres:19-alpine')
  expect(readFileSync(join(oidcStackDir, 'docker/postgres-init.sql'), 'utf8')).not.toContain('extension if not exists vector')
  expect(readFileSync(join(oidcStackDir, 'index.html'), 'utf8')).toContain('<html lang="pt-BR">')
  const welcomeTsx = readFileSync(join(oidcStackDir, 'modules/home/pages/Welcome.tsx'), 'utf8')
  expect(welcomeTsx).toContain('Status da API:')
  expect(welcomeTsx).toContain('carregando…')
  expect(welcomeTsx).toContain('Conectado como')
  expect(existsSync(join(oidcStackDir, 'modules/oidc/routes/login.get.ts'))).toBe(true)
  expect(existsSync(join(oidcStackDir, 'modules/oidc/routes/callback.get.ts'))).toBe(true)
  expect(readFileSync(join(oidcStackDir, '.env.example'), 'utf8')).toContain('OIDC_ISSUER=')
  expect(readFileSync(join(oidcStackDir, '.env.example'), 'utf8')).toContain('Optional OIDC client secret')
  expect(readFileSync(join(oidcStackDir, '.env.example'), 'utf8')).toContain('OIDC_CLIENT_SECRET=')
  expect(readFileSync(join(oidcStackDir, 'app.ts'), 'utf8')).toContain("loginPath: '/api/oidc/login'")
  // Copying .env.example to .env verbatim (empty OIDC_CLIENT_ID= and OIDC_CLIENT_SECRET=) must still pass check --tests!
  copyFileSync(join(oidcStackDir, '.env.example'), join(oidcStackDir, '.env'))
  linkReactModules(oidcStackDir)
  const oidcStackCheck = await fellowWithEnv(oidcStackDir, { DATABASE_URL: '' }, 'check', '--tests')
  expect({ exitCode: oidcStackCheck.exitCode, diagnostics: oidcStackCheck.result.diagnostics }).toEqual({ exitCode: 0, diagnostics: [] })
  // A database nobody started is not a fault of the code, and the answer says so.
  const withoutServer = await fellowWithEnv(oidcStackDir, { DATABASE_URL: 'postgres://app@127.0.0.1:1/app' }, 'check', '--tests')
  expect({ exitCode: withoutServer.exitCode, ids: [...new Set(withoutServer.result.diagnostics.map(({ id }) => id))] }).toEqual({ exitCode: 3, ids: ['FW-ENV-005'] })

  // Invalid --stack combination fails cleanly before creating files
  const invalidDir = join(base, 'invalid-stack')
  const badStack = await fellow(null, 'new', 'bad', '--stack', JSON.stringify({ kind: 'saas', tenancy: 'multi', database: 'none' }), '--dir', invalidDir)
  expect(badStack.exitCode).toBe(1)
  expect(badStack.result.diagnostics.map((d) => d.id)).toContain('FW-STACK-001')
  expect(existsSync(invalidDir)).toBe(false)
}, 180_000)

test('module template: an external developer builds, checks, signs and publishes a module', async () => {
  const dir = join(base, 'module')
  expect((await fellow(dir, 'make:resource', 'demo_module.item', '--fields', 'title:string')).exitCode).toBe(0)
  expect((await fellow(dir, 'fix')).exitCode).toBe(0)
  expect((await fellow(dir, 'check')).result.diagnostics.filter((d) => !d.id.startsWith('FW-TEST'))).toEqual([])
  expect((await fellow(dir, 'registry:init', 'registry', '--name', 'local')).exitCode).toBe(0)

  // The id of one entity does not compile in the place of another's.
  expect((await fellow(dir, 'make:entity', 'demo_module.box', '--fields', 'title:string')).exitCode).toBe(0)
  const swap = join(dir, 'modules/demo_module/services/swap.ts')
  const swapped = (id: string) => `import type { BoxId } from '../entities/box'\nimport type { ItemId } from '../entities/item'\nimport { getItem } from './items'\n\nexport const read = (item: ItemId, box: BoxId) => [getItem(${id}), box, item]\n`
  writeFileSync(swap, swapped('item'))
  // What `make:route` writes for `:id` goes straight to the service.
  expect((await fellow(dir, 'make:route', 'demo_module.item.archive', '--method', 'POST', '--path', '/api/demo-module/items/:id/archive')).exitCode).toBe(0)
  const archive = join(dir, 'modules/demo_module/routes/item.archive.ts')
  writeFileSync(archive, readFileSync(archive, 'utf8').replace('handler: async () => {', 'handler: async ({ input }) => {\n    await getItem(input.params.id)').replace("import { itemId }", "import { getItem } from '../services/items'\nimport { itemId }"))
  expect((await fellow(dir, 'fix')).exitCode).toBe(0)
  expect((await fellow(dir, 'check')).result.diagnostics.filter((d) => d.severity === 'error')).toEqual([])
  writeFileSync(swap, swapped('box'))
  const refused = (await fellow(dir, 'check')).result.diagnostics.filter((d) => d.severity === 'error')
  expect(refused.map((d) => d.file)).toEqual(['modules/demo_module/services/swap.ts'])
  expect(refused[0]!.message).toContain('demo_module.item')
  rmSync(swap)
  rmSync(join(dir, 'modules/demo_module/entities/box.ts'))
  rmSync(join(dir, 'modules/demo_module/migrations/0002_create_demo_module_boxes.sql'))
  expect((await fellow(dir, 'module:keygen')).exitCode).toBe(0)
  const packed = await fellow(dir, 'module:pack', 'demo_module', '--sign', '.fellow/keys/publisher.key.pem')
  expect(packed.result.data.signed).toBe(true)
  const path = 'dist/modules/demo_module-0.1.0.tgz'
  recordApproval(dir, { action: 'module.publish', target: path, digest: fileDigest(dir, path)!, approvedBy: 'test', approvedAt: new Date().toISOString() })
  const published = await fellow(dir, 'module:publish', path, '--registry', 'local')
  expect(published.exitCode).toBe(0)
  const catalog = await fellow(dir, 'catalog')
  expect(catalog.result.data.modules).toEqual([expect.objectContaining({ id: 'demo_module', latest: '0.1.0', installed: '0.1.0' })])
}, 60_000)

test('an upgrade says what a new project has on and this one does not, and turns nothing on', async () => {
  const dir = join(base, 'older')
  expect((await fellow(null, 'new', 'older', '--template', 'saas', '--workspace', '--dir', dir)).exitCode).toBe(0)
  symlinkSync(installed, join(dir, 'node_modules'), 'dir')
  const off = async () => (await whatIsOff(await loadProject(dir))).map(({ id }) => id)
  await ownRepository(dir)
  const without = async (file: string, change: (text: string) => string | null) => {
    const path = join(dir, file)
    const text = readFileSync(path, 'utf8')
    const next = change(text)
    expect(next).not.toBe(text)
    if (next === null) rmSync(path)
    else writeFileSync(path, next)
    const said = await off()
    writeFileSync(path, text)
    return said
  }
  const app = (from: RegExp) => without('app.ts', (text) => text.replace(from, ''))
  expect(await off()).toEqual([])
  expect(await without('bunfig.toml', () => null)).toEqual(['lint'])
  expect(await without('tsconfig.json', (text) => JSON.stringify({ ...JSON.parse(text), contentMappers: undefined }))).toEqual(['vue-types'])
  expect(await without('modules/accounts/tests/routes.contracts.test.ts', () => null)).toEqual(['contracts'])
  expect(await without('package.json', (text) => text.replace(' --strict', ''))).toEqual(['strict'])
  expect(await without('.github/workflows/ci.yml', () => null)).toEqual(['ci'])
  expect(await without('.fellow/approvals.json', () => null)).toEqual([])
  expect(await app(/session: \{ current: currentMembership \},/)).toEqual(['current'])
  expect(await app(/verifyStatus: true/)).toEqual(['suspended'])
  expect(await app(/atomicAudit: true,/)).toEqual(['atomic'])
  expect(await without('.env.example', (text) => text.replaceAll('FELLOW_MIGRATE_DATABASE_URL', 'OWNER_URL'))).toEqual(['roles'])
  expect(await app(/datesAsText: true/)).toEqual(['browser-types'])
  // An `app.ts` whose options are not written out says nothing of them, and neither does the list.
  expect(await without('app.ts', (text) => text.replace('export default defineApp({', 'const options = {').replace(/\}\)\s*$/, '}\nexport default defineApp(options)\n'))).toEqual([])

  for (const file of ['bunfig.toml', '.fellow/approvals.json']) rmSync(join(dir, file))
  writeFileSync(join(dir, 'app.ts'), readFileSync(join(dir, 'app.ts'), 'utf8').replace(/approvals: \[[^\]]*\],/, ''))
  const upgraded = await fellow(dir, 'upgrade')
  expect(upgraded.result.data.off).toEqual([
    { id: 'lint', what: expect.stringContaining('`fellow check`'), how: expect.stringContaining('`fellow make:ci`') },
    { id: 'access', what: expect.stringContaining('`fellow build`'), how: expect.stringContaining('A person runs `fellow approve auth.change`') },
  ])
  expect(existsSync(join(dir, 'bunfig.toml'))).toBe(false)
  expect((await fellow(dir, 'upgrade:check')).result.data.off).toEqual(upgraded.result.data.off)
})
