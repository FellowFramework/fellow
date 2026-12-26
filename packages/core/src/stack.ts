import type { Diagnostic } from './diagnostics'
import { FELLOW_MANIFEST } from './manifest'

export const STACK_KINDS = ['site', 'web-app', 'saas', 'api', 'module'] as const
export const STACK_FRONTENDS = ['vue', 'astro', 'react', 'none'] as const
export const STACK_DATABASES = ['postgres', 'none'] as const
export const STACK_TENANCIES = ['none', 'multi'] as const
export const STACK_AUTHS = ['none', 'sessions', 'bearer', 'oidc'] as const
export const STACK_CACHES = ['none', 'memory', 'postgres', 'redis'] as const
export const STACK_STORAGES = ['none', 'local', 's3'] as const
export const STACK_NOTIFICATION_CHANNELS = ['database', 'smtp', 'webhook'] as const
export const STACK_OPERATIONS = ['jobs', 'workflows', 'schedules', 'realtime'] as const
export const STACK_KNOWLEDGE_MODES = ['none', 'docs', 'docs+contracts'] as const
export const STACK_TELEMETRY_MODES = ['none', 'otel'] as const
export const STACK_DEPLOYS = ['aot-binary', 'bun-server', 'compiled-binary', 'static', 'cloudflare-static'] as const
export const STACK_SCALES = ['single-instance', 'multi-instance'] as const
export const STACK_TEMPLATES = ['web', 'saas', 'astro', 'api', 'module'] as const
export const STACK_ASSISTANTS = ['claude', 'codex', 'gemini', 'qwen'] as const

export type StackKind = (typeof STACK_KINDS)[number]
export type StackFrontend = (typeof STACK_FRONTENDS)[number]
export type StackDatabase = (typeof STACK_DATABASES)[number]
export type StackTenancy = (typeof STACK_TENANCIES)[number]
export type StackAuth = (typeof STACK_AUTHS)[number]
export type StackCache = (typeof STACK_CACHES)[number]
export type StackStorage = (typeof STACK_STORAGES)[number]
export type StackNotificationChannel = (typeof STACK_NOTIFICATION_CHANNELS)[number]
export type StackOperation = (typeof STACK_OPERATIONS)[number]
export type StackKnowledge = (typeof STACK_KNOWLEDGE_MODES)[number]
export type StackTelemetry = (typeof STACK_TELEMETRY_MODES)[number]
export type StackDeploy = (typeof STACK_DEPLOYS)[number]
export type StackScale = (typeof STACK_SCALES)[number]
export type StackTemplate = (typeof STACK_TEMPLATES)[number]
export type StackAssistant = (typeof STACK_ASSISTANTS)[number]

/** Permanent instruction file read by each supported AI coding assistant. */
export const ASSISTANT_FILES: Record<StackAssistant, string> = {
  claude: 'CLAUDE.md',
  codex: 'AGENTS.md',
  gemini: 'GEMINI.md',
  qwen: 'QWEN.md',
}

const PG = `PostgreSQL ${FELLOW_MANIFEST.requirements.postgresql}`

/** Partial answers gathered from a user (or an AI coding agent interviewing the user). */
export interface StackAnswers {
  projectName?: string
  kind?: StackKind
  frontend?: StackFrontend
  database?: StackDatabase
  /** Enable pgvector (`pgvector/pgvector:pg19` + `CREATE EXTENSION IF NOT EXISTS vector` in Docker init). Default: true when database is postgres. */
  pgvector?: boolean
  tenancy?: StackTenancy
  auth?: StackAuth
  cache?: StackCache
  storage?: StackStorage
  notifications?: StackNotificationChannel[]
  operations?: StackOperation[]
  knowledge?: StackKnowledge
  ask?: boolean
  telemetry?: StackTelemetry
  deploy?: StackDeploy
  scale?: StackScale
  docker?: boolean
  assistants?: StackAssistant[]
}

/** Fully resolved stack decisions with every implicit default filled in. */
export interface ResolvedStackAnswers {
  projectName: string
  kind: StackKind
  frontend: StackFrontend
  database: StackDatabase
  pgvector: boolean
  tenancy: StackTenancy
  auth: StackAuth
  cache: StackCache
  storage: StackStorage
  notifications: StackNotificationChannel[]
  operations: StackOperation[]
  knowledge: StackKnowledge
  ask: boolean
  telemetry: StackTelemetry
  deploy: StackDeploy
  scale: StackScale
  docker: boolean
  assistants: StackAssistant[]
}

export interface StackQuestionOption {
  value: string | boolean
  label: string
  summary: string
  /** Honest trade-off or requirement the AI should mention when relevant. */
  note?: string
}

export interface StackQuestion {
  id: keyof StackAnswers
  /** Plain-language question without framework jargon; an AI agent can adapt it to the user's language. */
  plainQuestion: string
  /** Why this decision changes the stack, in plain words. */
  whyItMatters: string
  required: boolean
  multi?: boolean
  default: unknown
  options: StackQuestionOption[]
}

export interface StackPackageRecommendation {
  name: string
  dev?: boolean
  reason: string
}

/** Variables read by the generated `modules/oidc/config.ts` (`fellow new` with auth "oidc", `fellow make:auth --oidc`). */
export const OIDC_ENV: StackEnvVar[] = [
  { name: 'OIDC_ISSUER', required: true, example: 'https://accounts.example.com', description: 'OpenID Connect issuer URL (read by modules/oidc/config.ts).' },
  { name: 'OIDC_CLIENT_ID', required: true, example: '', description: 'OIDC client id.' },
  { name: 'OIDC_CLIENT_SECRET', required: false, example: '', description: 'Optional OIDC client secret (leave empty for public PKCE clients).' },
  { name: 'OIDC_REDIRECT_URI', required: false, example: 'http://localhost:3000/api/oidc/callback', description: 'Callback URL registered with the identity provider.' },
]

export interface StackEnvVar {
  name: string
  required: boolean
  example: string
  description: string
}

export interface StackProcess {
  name: string
  command: string
  when: string
}

/** Complete, validated architecture blueprint for a Fellow project (persisted in `.fellow/stack.json`). */
export interface StackBlueprint {
  schemaVersion: 1
  fellow: string
  name: string
  template: StackTemplate
  answers: ResolvedStackAnswers
  packages: StackPackageRecommendation[]
  env: StackEnvVar[]
  processes: StackProcess[]
  deploy: {
    target: StackDeploy
    buildCommand: string
    startCommand: string
    notes: string[]
  }
  commands: {
    create: string
    setup: string[]
    verify: string[]
    run: string[]
  }
  rationales: string[]
  limits: string[]
}

/** Incremental migration plan when evolving an existing Fellow project's stack. */
export interface StackEvolutionDiff {
  packagesToAdd: StackPackageRecommendation[]
  envToAdd: StackEnvVar[]
  appChanges: string[]
  commands: string[]
}

export interface StackPlanInput {
  answers?: Partial<StackAnswers>
  /** Existing project blueprint when evolving an application instead of creating one. */
  current?: StackBlueprint
  /** Fill unanswered questions with sensible defaults so a ready blueprint is returned immediately. */
  useDefaults?: boolean
  /** Keys that came with the answers and are not answers (`unknown` of `parseStackAnswers`): the plan says that it did not use them. */
  unknown?: string[]
}

export interface StackPlanResult {
  status: 'needs-input' | 'ready' | 'invalid'
  answers: Partial<StackAnswers>
  missing: (keyof StackAnswers)[]
  /** At most 4 focused, plain-language questions to ask next. Empty when `status === 'ready'`. */
  nextQuestions: StackQuestion[]
  /** Present when valid (preview with defaults while `needs-input`, final when `ready`). */
  blueprint: StackBlueprint | null
  /** Present when `current` was provided and `blueprint` is valid. */
  diff?: StackEvolutionDiff
  diagnostics: Diagnostic[]
}

const SAFE_NAME = /^[a-z][a-z0-9-]*$/
const sanitizeName = (name?: string) => (name && SAFE_NAME.test(name) ? name : 'my-app')

function oneOf<T extends string>(value: unknown, allowed: readonly T[], field: string, issues: string[]): T | undefined {
  if (value === undefined) return undefined
  if (typeof value === 'string' && (allowed as readonly string[]).includes(value)) return value as T
  issues.push(`Invalid "${field}": ${JSON.stringify(value)}. Expected one of: ${allowed.join(', ')}.`)
  return undefined
}

function listOf<T extends string>(value: unknown, allowed: readonly T[], field: string, issues: string[]): T[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value)) {
    issues.push(`Invalid "${field}": expected an array of (${allowed.join(', ')}).`)
    return undefined
  }
  const out: T[] = []
  for (const item of value) {
    if (typeof item === 'string' && (allowed as readonly string[]).includes(item)) {
      if (!out.includes(item as T)) out.push(item as T)
    } else {
      issues.push(`Invalid item in "${field}": ${JSON.stringify(item)}. Expected one of: ${allowed.join(', ')}.`)
    }
  }
  return out
}

function boolOf(value: unknown, field: string, issues: string[]): boolean | undefined {
  if (value === undefined) return undefined
  if (typeof value === 'boolean') return value
  issues.push(`Invalid "${field}": expected a boolean.`)
  return undefined
}

const ANSWERS: ReadonlySet<string> = new Set<keyof StackAnswers>([
  'projectName', 'kind', 'frontend', 'database', 'pgvector', 'tenancy', 'auth', 'cache', 'storage', 'notifications', 'operations', 'knowledge', 'ask', 'telemetry', 'deploy', 'scale', 'docker', 'assistants',
])

/** Validates arbitrary JSON (or a persisted `StackBlueprint`) into clean partial `StackAnswers` without runtime deps. `unknown` are the keys that are not answers. */
export function parseStackAnswers(raw: unknown): { ok: true; value: Partial<StackAnswers>; unknown?: string[] } | { ok: false; issues: string[] } {
  if (raw === undefined || raw === null) return { ok: true, value: {} }
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, issues: ['Stack answers must be a JSON object.'] }
  }
  const obj = raw as Record<string, unknown>
  const source = obj.schemaVersion === 1 && obj.answers && typeof obj.answers === 'object' && !Array.isArray(obj.answers)
    ? (obj.answers as Record<string, unknown>)
    : obj
  const issues: string[] = []
  const value: Partial<StackAnswers> = {}

  if (source.projectName !== undefined) {
    if (typeof source.projectName === 'string' && SAFE_NAME.test(source.projectName)) value.projectName = source.projectName
    else issues.push('Invalid "projectName": use lowercase letters, digits and hyphens, starting with a letter.')
  }
  const kind = oneOf(source.kind, STACK_KINDS, 'kind', issues)
  if (kind !== undefined) value.kind = kind
  const frontend = oneOf(source.frontend, STACK_FRONTENDS, 'frontend', issues)
  if (frontend !== undefined) value.frontend = frontend
  const database = oneOf(source.database, STACK_DATABASES, 'database', issues)
  if (database !== undefined) value.database = database
  const pgvector = boolOf(source.pgvector, 'pgvector', issues)
  if (pgvector !== undefined) value.pgvector = pgvector
  const tenancy = oneOf(source.tenancy, STACK_TENANCIES, 'tenancy', issues)
  if (tenancy !== undefined) value.tenancy = tenancy
  const auth = oneOf(source.auth, STACK_AUTHS, 'auth', issues)
  if (auth !== undefined) value.auth = auth
  const cache = oneOf(source.cache, STACK_CACHES, 'cache', issues)
  if (cache !== undefined) value.cache = cache
  const storage = oneOf(source.storage, STACK_STORAGES, 'storage', issues)
  if (storage !== undefined) value.storage = storage
  const notifications = listOf(source.notifications, STACK_NOTIFICATION_CHANNELS, 'notifications', issues)
  if (notifications !== undefined) value.notifications = notifications
  const operations = listOf(source.operations, STACK_OPERATIONS, 'operations', issues)
  if (operations !== undefined) value.operations = operations
  const knowledge = oneOf(source.knowledge, STACK_KNOWLEDGE_MODES, 'knowledge', issues)
  if (knowledge !== undefined) value.knowledge = knowledge
  const ask = boolOf(source.ask, 'ask', issues)
  if (ask !== undefined) value.ask = ask
  const telemetry = oneOf(source.telemetry, STACK_TELEMETRY_MODES, 'telemetry', issues)
  if (telemetry !== undefined) value.telemetry = telemetry
  const deploy = oneOf(source.deploy, STACK_DEPLOYS, 'deploy', issues)
  if (deploy !== undefined) value.deploy = deploy
  const scale = oneOf(source.scale, STACK_SCALES, 'scale', issues)
  if (scale !== undefined) value.scale = scale
  const docker = boolOf(source.docker, 'docker', issues)
  if (docker !== undefined) value.docker = docker
  const assistants = listOf(source.assistants, STACK_ASSISTANTS, 'assistants', issues)
  if (assistants !== undefined) value.assistants = assistants

  const unknown = Object.keys(source).filter((key) => !ANSWERS.has(key))
  return issues.length > 0 ? { ok: false, issues } : { ok: true, value, ...(unknown.length > 0 ? { unknown } : {}) }
}

/** Computes sensible defaults for any unanswered decision based on what is already known. */
export function resolveStackAnswers(input: Partial<StackAnswers> = {}): ResolvedStackAnswers {
  const kind: StackKind = input.kind ?? 'web-app'
  const frontend: StackFrontend =
    input.frontend ??
    (kind === 'site' ? 'astro' : kind === 'api' ? 'none' : 'vue')

  const database: StackDatabase =
    input.database ??
    (kind === 'site' ? 'none' : 'postgres')

  const pgvector: boolean = database === 'postgres' ? (input.pgvector ?? true) : false

  const auth: StackAuth =
    input.auth ??
    (kind === 'site' || (database === 'none' && kind !== 'saas') ? 'none' : kind === 'api' ? 'bearer' : 'sessions')

  // An API key belongs to a tenant.
  const tenancy: StackTenancy =
    input.tenancy ??
    (kind === 'saas' || (kind === 'api' && hasApiKeys({ auth, database })) ? 'multi' : 'none')

  const deploy: StackDeploy =
    input.deploy ??
    (kind === 'site' && database === 'none'
      ? frontend === 'astro'
        ? 'cloudflare-static'
        : 'static'
      : 'aot-binary')

  const isStatic = deploy === 'static' || deploy === 'cloudflare-static'
  const scale: StackScale = input.scale ?? 'single-instance'

  const cache: StackCache =
    input.cache ??
    (isStatic ? 'none' : scale !== 'multi-instance' ? 'memory' : database === 'postgres' ? 'postgres' : 'redis')

  const storage: StackStorage = input.storage ?? 'none'
  const notifications: StackNotificationChannel[] = [...new Set(input.notifications ?? [])]
  const operations: StackOperation[] = [...new Set(input.operations ?? [])]
  const ask: boolean = input.ask ?? kind === 'site'
  const knowledge: StackKnowledge =
    input.knowledge ??
    (isStatic ? 'none' : ask ? 'docs+contracts' : 'none')
  const telemetry: StackTelemetry = input.telemetry ?? 'none'
  const needsDockerInfra = database === 'postgres' || cache === 'redis' || storage === 's3'
  const docker: boolean = input.docker ?? needsDockerInfra
  const assistants: StackAssistant[] = input.assistants === undefined ? ['claude', 'codex'] : [...new Set(input.assistants)]

  return {
    projectName: sanitizeName(input.projectName),
    kind,
    frontend,
    database,
    pgvector,
    tenancy,
    auth,
    cache,
    storage,
    notifications,
    operations,
    knowledge,
    ask,
    telemetry,
    deploy,
    scale,
    docker,
    assistants,
  }
}

/**
 * Returns the remaining plain-language questions needed to pick the right Fellow stack.
 * Irrelevant branches (for example a cache server or PostgreSQL RLS for a static site) are pruned automatically.
 */
export function stackQuestions(raw: Partial<StackAnswers> = {}, current?: StackBlueprint): StackQuestion[] {
  const answers: Partial<StackAnswers> = current ? { ...current.answers, ...raw } : raw
  const questions: StackQuestion[] = []

  if (!answers.kind) {
    questions.push({
      id: 'kind',
      plainQuestion: 'What kind of software are you building?',
      whyItMatters: 'Determines the starting template, whether you need user accounts or customer isolation, and how it is hosted.',
      required: true,
      default: 'web-app',
      options: [
        { value: 'site', label: 'Website or documentation', summary: 'Institutional site, landing page or docs — fast, SEO-friendly, often hosted statically.' },
        { value: 'web-app', label: 'Web application', summary: 'Interactive app for one company, team or public audience.' },
        { value: 'saas', label: 'Multi-tenant SaaS', summary: 'Product served to multiple customer organizations whose data must stay strictly isolated.' },
        { value: 'api', label: 'Backend API / service', summary: 'Typed HTTP API with OpenAPI 3.2.1 for a mobile app, React app or external integrations.' },
        { value: 'module', label: 'Reusable Fellow module', summary: 'Business module packaged and signed to be installed in other Fellow apps.' },
      ],
    })
    return questions
  }

  const kind = answers.kind

  if (!answers.frontend && kind !== 'api' && kind !== 'module') {
    if (kind === 'site') {
      questions.push({
        id: 'frontend',
        plainQuestion: 'How do you want to build the pages of the site?',
        whyItMatters: 'Astro is the best fit for content-heavy and static sites; Vue is better if the site also has rich interactive screens.',
        required: true,
        default: 'astro',
        options: [
          { value: 'astro', label: 'Astro (recommended for sites)', summary: 'Content-first HTML pages with built-in Fellow docs, llms.txt, sitemap and agent routes.' },
          { value: 'vue', label: 'Vue 3', summary: 'Fellow pages with static export (`fellow build --preset static`) and interactive Vue components.' },
        ],
      })
    } else {
      questions.push({
        id: 'frontend',
        plainQuestion: 'Which interface technology do you want to use?',
        whyItMatters: 'Vue 3 and React 19.3 both run Fellow’s integrated Inertia v3 page pipeline (`definePage`) in one Bun process without Vite; Astro fits content sites with Bun endpoints.',
        required: true,
        default: 'vue',
        options: [
          { value: 'vue', label: 'Vue 3 (recommended)', summary: 'Integrated Inertia v3 pages (`@fellowframework/vue`), typed API client, forms, pagination and state-preserving HMR in one Bun process.' },
          { value: 'react', label: 'React 19.3', summary: 'Integrated Inertia v3 pages (`@fellowframework/react`), typed API client, hooks (`useForm`, `useQuery`, `usePagination`, `useAuth`, `useChannel`) in one Bun process.' },
          { value: 'astro', label: 'Astro', summary: 'Astro pages calling Fellow routes via `fellowEndpoint` (requires Bun server hosting).' },
        ],
      })
    }
  }

  if (!answers.database && kind !== 'saas' && kind !== 'module') {
    questions.push({
      id: 'database',
      plainQuestion: 'Does this project need to store data in a database?',
      whyItMatters: `Skipping a database keeps hosting simpler and cheaper; ${PG} unlocks accounts, migrations, queues and tenant isolation.`,
      required: true,
      default: kind === 'site' ? 'none' : 'postgres',
      options: [
        { value: 'postgres', label: `Yes — ${PG}`, summary: 'Persistent data, SQL migrations, accounts, audit log and background jobs.' },
        { value: 'none', label: 'No database needed', summary: 'Static content, files or stateless API endpoints with no database to manage.' },
      ],
    })
  }

  const resolved = resolveStackAnswers(answers)
  const isStaticSite = kind === 'site' && resolved.database === 'none'

  if (!answers.tenancy && resolved.database === 'postgres' && kind !== 'saas' && kind !== 'site') {
    questions.push({
      id: 'tenancy',
      plainQuestion: 'Will different customer organizations share this system with separated data?',
      whyItMatters: 'Multi-tenancy enables two-layer isolation (scoped queries + forced PostgreSQL row-level security) from day one.',
      required: false,
      default: resolved.tenancy,
      options: [
        { value: 'none', label: 'Single organization / shared', summary: 'Simpler data model when all users belong to one workspace.' },
        { value: 'multi', label: 'Multiple isolated customers (tenants)', summary: 'Enforces tenant scoping and PostgreSQL RLS so one customer can never read another’s data.' },
      ],
    })
  }

  if (!answers.auth && !isStaticSite && kind !== 'saas') {
    questions.push({
      id: 'auth',
      plainQuestion: 'How will people or systems sign in?',
      whyItMatters: 'Sets up the right authentication flow (session cookies with CSRF, bearer tokens, external SSO or fully public).',
      required: false,
      default: resolved.auth,
      options: [
        ...(resolved.database === 'postgres'
          ? [{ value: 'sessions', label: 'Email & password login', summary: 'Built-in accounts module with HttpOnly session cookies, CSRF protection and rate limiting.' }]
          : []),
        resolved.database === 'postgres'
          ? { value: 'bearer', label: 'API keys and tokens (Bearer)', summary: 'Keys for integrations, each of one customer and with its own permissions, and signed tokens for mobile apps or CLIs.' }
          : { value: 'bearer', label: 'API tokens (Bearer / JWT)', summary: 'Stateless signed tokens for mobile apps, CLIs or server-to-server calls.' },
        { value: 'oidc', label: 'External SSO (OpenID Connect)', summary: 'Sign in with an external identity provider (Google, Keycloak, Auth0, Entra ID).' },
        { value: 'none', label: 'Public (no login)', summary: 'Every endpoint or page is open without authentication.' },
      ],
    })
  }

  if (!isStaticSite) {
    if (!answers.storage) {
      questions.push({
        id: 'storage',
        plainQuestion: 'Will users upload files (PDFs, images, spreadsheets)?',
        whyItMatters: 'Fellow validates uploads by real file bytes and supports either local disk or S3-compatible object storage (S3, Cloudflare R2, MinIO).',
        required: false,
        default: 'none',
        options: [
          { value: 'none', label: 'No file uploads', summary: 'Keep storage unconfigured until needed.' },
          { value: 'local', label: 'Local disk (simple, 1 server)', summary: 'Stores files in `./storage` with tenant isolation; best for single-server deployments.' },
          { value: 's3', label: 'S3 / R2 / MinIO (recommended for production)', summary: 'Uses Bun’s native S3 client with presigned temporary download URLs.' },
        ],
      })
    }

    if (answers.notifications === undefined) {
      questions.push({
        id: 'notifications',
        plainQuestion: 'Does the system need to send emails, in-app alerts or webhooks?',
        whyItMatters: 'Configures Fellow notification channels in `app.ts` and the required variables in `.env.example`.',
        required: false,
        multi: true,
        default: [],
        options: [
          { value: 'smtp', label: 'Email (SMTP)', summary: 'Transactional emails via SMTP.' },
          ...(resolved.database === 'postgres'
            ? [{ value: 'database', label: 'In-app notifications', summary: 'Tenant-isolated notification inbox stored in PostgreSQL.' }]
            : []),
          { value: 'webhook', label: 'Webhooks (SMS / WhatsApp / integrations)', summary: 'Outbound webhook channel for external messaging gateways.' },
        ],
      })
    }

    if (answers.operations === undefined && resolved.database === 'postgres') {
      questions.push({
        id: 'operations',
        plainQuestion: 'Will there be background work, scheduled tasks or live screen updates?',
        whyItMatters: 'Fellow includes transactional PostgreSQL queues, durable workflows, per-tenant cron and SSE channels without extra brokers.',
        required: false,
        multi: true,
        default: [],
        options: [
          { value: 'jobs', label: 'Background jobs', summary: 'Async work with retries and dead-letter queue (`fellow work`).' },
          { value: 'workflows', label: 'Multi-step workflows', summary: 'Long-running processes with sleeps, human signals and compensations.' },
          { value: 'schedules', label: 'Scheduled tasks (cron)', summary: 'Periodic jobs per tenant without duplicates.' },
          { value: 'realtime', label: 'Live updates (SSE)', summary: 'Real-time Server-Sent Events delivered after database commit.' },
        ],
      })
    }

    if (!answers.scale && !answers.cache) {
      questions.push({
        id: 'scale',
        plainQuestion: 'How do you expect to run it in production?',
        whyItMatters: 'One server uses zero-setup in-memory cache; multiple servers behind a load balancer share the cache and live updates through PostgreSQL, with no extra service.',
        required: false,
        default: 'single-instance',
        options: [
          { value: 'single-instance', label: 'Single server (simplest)', summary: 'One Bun process (plus optional worker) with an in-memory cache.' },
          { value: 'multi-instance', label: 'Multiple servers (scaled horizontally)', summary: 'Shares the cache and rate limits through PostgreSQL (`FELLOW_CACHE=postgres`); Redis, Valkey or KiviDB only without a database or for very high volume.' },
        ],
      })
    }
  }

  if (answers.ask === undefined) {
    questions.push({
      id: 'ask',
      plainQuestion: 'Do you want built-in on-device Q&A (`<fellow-ask>`) and agent tools (WebMCP / `/mcp`)?',
      whyItMatters: 'Adds `@fellowframework/ask` so visitors can ask questions privately on their device and AI agents can query the site/app directly.',
      required: false,
      default: kind === 'site',
      options: [
        { value: true, label: 'Yes — include Ask and agent tools', summary: 'Adds `<fellow-ask>`, `capabilities()`, page translation and WebMCP/MCP tools.' },
        { value: false, label: 'No — keep it minimal for now', summary: 'Can be added any time later with `bun add @fellowframework/ask`.' },
      ],
    })
  }

  if (!answers.deploy) {
    questions.push({
      id: 'deploy',
      plainQuestion: 'Where do you plan to host this project?',
      whyItMatters: 'Selects the right build profile and verifies compatibility (for example, static hosts vs Bun servers).',
      required: false,
      default: isStaticSite ? (resolved.frontend === 'astro' ? 'cloudflare-static' : 'static') : 'aot-binary',
      options: isStaticSite
        ? [
            { value: 'cloudflare-static', label: 'Cloudflare Workers / Pages (static)', summary: 'Zero-server static site with optional Worker for `/mcp` and headers (like fellow.run).' },
            { value: 'static', label: 'Any static host (Netlify, GitHub Pages, nginx)', summary: 'Plain HTML/CSS/JS files with no server runtime.' },
          ]
        : [
            {
              value: 'aot-binary',
              label: 'Single AOT executable (default)',
              summary: '`fellow build` compiles to native machine code in `.output/aot/<name>` + `public/` (experimental in Bun 1.5).',
              note: 'Builds only for the platform it runs on (build in CI or Docker matching production). `fellow work` and `fellow migrate` run via Bun CLI; optional OpenTelemetry SDK (`import()` by variable name) is not bundled.',
            },
            { value: 'bun-server', label: 'Container / VM / PaaS with Bun', summary: '`fellow build --profile production` → `bun .output/server/index.mjs`.' },
            { value: 'compiled-binary', label: 'Single JIT executable (cross-compile)', summary: '`fellow build --profile compiled --target <target>` produces one standalone JIT binary + `public/`.' },
          ],
    })
  }

  if (answers.assistants === undefined) {
    questions.push({
      id: 'assistants',
      plainQuestion: 'Which AI coding assistant(s) will work on this project?',
      whyItMatters: 'Generates lean, up-to-date permanent instruction files (CLAUDE.md, QWEN.md, AGENTS.md, GEMINI.md) tailored to this stack without context bloat.',
      required: false,
      multi: true,
      default: ['claude', 'codex'],
      options: [
        { value: 'claude', label: 'Claude Code (`CLAUDE.md`)', summary: 'Lean permanent instructions following Claude 5+ context engineering rules.' },
        { value: 'codex', label: 'OpenAI Codex / Universal (`AGENTS.md`)', summary: 'Open standard permanent instructions read by Codex and multi-agent tools.' },
        { value: 'qwen', label: 'Qwen Code (`QWEN.md`)', summary: 'Permanent instruction file read automatically by Qwen Code.' },
        { value: 'gemini', label: 'Gemini CLI / Antigravity (`GEMINI.md`)', summary: 'Permanent instruction file read automatically by Gemini CLI and Antigravity.' },
      ],
    })
  }

  return questions
}

function validateStack(answers: ResolvedStackAnswers): Diagnostic[] {
  const diagnostics: Diagnostic[] = []
  const isStatic = answers.deploy === 'static' || answers.deploy === 'cloudflare-static'

  if (answers.tenancy === 'multi' && answers.database === 'none') {
    diagnostics.push({
      id: 'FW-STACK-001',
      severity: 'error',
      rule: 'stack-tenancy-requires-postgres',
      message: `Multi-tenant isolation requires ${PG} (forced row-level security).`,
      suggestion: 'Set `database: "postgres"` or switch `tenancy` to `"none"`.',
    })
  }

  const dbFeatures: string[] = []
  if (answers.auth === 'sessions') dbFeatures.push('session authentication')
  if (answers.notifications.includes('database')) dbFeatures.push('in-app database notifications')
  if (answers.cache === 'postgres') dbFeatures.push('shared cache in PostgreSQL')
  for (const op of ['jobs', 'workflows', 'schedules'] as const) {
    if (answers.operations.includes(op)) dbFeatures.push(op)
  }
  if (answers.database === 'none' && dbFeatures.length > 0) {
    diagnostics.push({
      id: 'FW-STACK-002',
      severity: 'error',
      rule: 'stack-features-require-postgres',
      message: `Selected features (${dbFeatures.join(', ')}) require ${PG}.`,
      suggestion: 'Set `database: "postgres"`, or remove database-backed features (for example use `auth: "bearer"` or `"none"`).',
    })
  }

  if (isStatic && (answers.database === 'postgres' || answers.kind === 'api' || answers.kind === 'saas' || answers.operations.length > 0)) {
    diagnostics.push({
      id: 'FW-STACK-003',
      severity: 'error',
      rule: 'stack-static-incompatible-with-server',
      message: `Deploy target "${answers.deploy}" serves static files only and cannot run PostgreSQL, server routes or background workers.`,
      suggestion: 'Use `deploy: "aot-binary"`, `"bun-server"` or `"compiled-binary"`, or keep the static Astro site separate from a Bun API.',
    })
  }

  if (answers.scale === 'multi-instance' && !isStatic && answers.cache !== 'redis' && answers.cache !== 'postgres') {
    diagnostics.push({
      id: 'FW-STACK-004',
      severity: 'warning',
      rule: 'stack-multi-instance-cache',
      message: 'Running multiple server instances with an in-memory cache does not share rate limits and cached state across processes.',
      suggestion: answers.database === 'postgres' ? 'Set `cache: "postgres"` (`FELLOW_CACHE=postgres`): it uses the database you already have.' : 'Set `cache: "redis"` (`FELLOW_CACHE=redis` and the `REDIS_URL` of a Redis, Valkey or KiviDB server), or add a PostgreSQL database and use `cache: "postgres"`.',
    })
  }

  if (answers.scale === 'multi-instance' && answers.storage === 'local') {
    diagnostics.push({
      id: 'FW-STACK-005',
      severity: 'warning',
      rule: 'stack-multi-instance-storage',
      message: 'Local disk storage is not shared across multiple server instances.',
      suggestion: 'Switch `storage` to `"s3"` (S3, Cloudflare R2 or MinIO).',
    })
  }

  if (answers.frontend === 'react') {
    diagnostics.push({
      id: 'FW-STACK-006',
      severity: 'info',
      rule: 'stack-react-ssr-opt-in',
      message: 'React 19.3 pages run over Inertia v3 (`@fellowframework/react`); set `ssr: true` in `app.ts` to enable server-side rendering with `hydrateRoot` hydration.',
      suggestion: 'Read `fellow docs react`, or pair with `astro` for fully static HTML-first marketing/docs sites.',
    })
  }

  if (answers.frontend === 'astro' && !isStatic) {
    diagnostics.push({
      id: 'FW-STACK-007',
      severity: 'info',
      rule: 'stack-astro-bun-runtime',
      message: 'Astro endpoints using `fellowEndpoint` run `@fellowframework/core`, which requires a Bun server (not Node.js adapters or Cloudflare Workers).',
      suggestion: 'Host the Astro server on Bun, or keep the Astro site static on Cloudflare Workers with a separate Bun API.',
    })
  }

  return diagnostics
}

/** Keys are rows of the database. Without one, `bearer` is signed tokens alone. */
const hasApiKeys = ({ auth, database }: Pick<ResolvedStackAnswers, 'auth' | 'database'>): boolean => auth === 'bearer' && database === 'postgres'

function chooseTemplate(answers: ResolvedStackAnswers): StackTemplate {
  if (answers.kind === 'module') return 'module'
  if (answers.frontend === 'astro') return 'astro'
  if (answers.frontend === 'none' || answers.kind === 'api') return 'api'
  if (answers.kind === 'saas' || answers.tenancy === 'multi') return 'saas'
  return 'web'
}

function buildBlueprint(answers: ResolvedStackAnswers, diagnostics: Diagnostic[]): StackBlueprint {
  const template = chooseTemplate(answers)
  const isAstro = template === 'astro'
  const isApi = template === 'api'
  const isVue = !isAstro && !isApi && answers.frontend === 'vue'
  const isReact = !isAstro && !isApi && answers.frontend === 'react'
  const isStatic = answers.deploy === 'static' || answers.deploy === 'cloudflare-static'
  const hasWorker = answers.operations.some((op) => op === 'jobs' || op === 'workflows' || op === 'schedules')

  const packages: StackPackageRecommendation[] = [
    { name: '@fellowframework/core', reason: isAstro ? 'Framework manifest, docs and (when needed) contracts/routes.' : 'Contracts, request pipeline, validation, tenancy, database and services.' },
  ]
  if (isVue) packages.push({ name: '@fellowframework/vue', reason: 'Vue 3 Inertia v3 adapter, typed route client, useForm, useQuery, usePagination and useAuth.' })
  if (isReact) {
    packages.push({ name: '@fellowframework/react', reason: 'React 19.3 Inertia v3 adapter, typed route client, useForm, useQuery, usePagination, useAuth and useChannel.' })
    packages.push({ name: 'react', reason: 'React 19.3 + react-dom + @inertiajs/react built by Bun.build on the same origin (no Vite).' })
  }
  if (isAstro) packages.push({ name: '@fellowframework/astro', reason: 'Astro integration: virtual:fellow manifest, docs collection, generated agent routes and fellowEndpoint.' })
  if (answers.ask) packages.push({ name: '@fellowframework/ask', reason: 'On-device <fellow-ask>, capabilities(), page translation, WebMCP tools and HTTP /mcp endpoint.' })
  if (!isAstro) packages.push({ name: '@fellowframework/build', dev: true, reason: 'Bun.build + Nitro v3 server build (and Vue SFC/HMR when using Vue) without Vite.' })
  packages.push({ name: '@fellowframework/cli', dev: true, reason: 'Generators, Architecture Validator, doctor, migrations, MCP server and docs:check.' })

  const env: StackEnvVar[] = []
  if (answers.database === 'postgres') {
    env.push({
      name: 'DATABASE_URL',
      required: true,
      example: `postgres://${answers.projectName}:${answers.projectName}@localhost:5432/${answers.projectName}`,
      description: `${PG} connection URL using a role that is NOT a superuser (so RLS is enforced).`,
    })
  }
  if (answers.auth !== 'none' || answers.tenancy === 'multi') {
    env.push({
      name: 'FELLOW_SECRET',
      required: true,
      example: '',
      description: 'At least 32 random bytes used to sign access tokens and file addresses (`openssl rand -hex 32`). `fellow dev` makes one for this computer.',
    })
  }
  if (answers.auth === 'oidc') env.push(...OIDC_ENV)
  if (answers.cache === 'postgres') {
    env.push({ name: 'FELLOW_CACHE', required: true, example: 'postgres', description: 'Shares the cache and rate limits across processes through the application database.' })
  }
  if (answers.cache === 'redis') {
    env.push(
      { name: 'FELLOW_CACHE', required: true, example: 'redis', description: 'Shares the cache across processes through a server that speaks the Redis protocol.' },
      { name: 'REDIS_URL', required: true, example: 'redis://localhost:6379', description: 'URL of the Redis, Valkey or KiviDB server (used by cache and broadcast).' },
    )
    if (answers.operations.includes('realtime')) {
      env.push({ name: 'FELLOW_BROADCAST', required: true, example: 'redis', description: 'Shares real-time SSE events across server and worker processes.' })
    }
  }
  if (answers.storage === 'local') {
    env.push({ name: 'FELLOW_STORAGE_PATH', required: false, example: './storage', description: 'Local directory for tenant-scoped uploads.' })
  } else if (answers.storage === 's3') {
    env.push(
      { name: 'FELLOW_STORAGE', required: true, example: 's3', description: 'Switches storage to Bun’s native S3 client (AWS S3, Cloudflare R2, MinIO).' },
      { name: 'S3_BUCKET', required: true, example: `${answers.projectName}-files`, description: 'Target bucket name.' },
      { name: 'S3_ENDPOINT', required: false, example: 'http://localhost:9000', description: 'Custom endpoint for Cloudflare R2 or local MinIO.' },
      { name: 'S3_ACCESS_KEY_ID', required: true, example: '', description: 'S3 access key.' },
      { name: 'S3_SECRET_ACCESS_KEY', required: true, example: '', description: 'S3 secret key.' },
    )
  }
  if (answers.notifications.includes('smtp')) {
    env.push(
      { name: 'SMTP_URL', required: true, example: 'smtp://localhost:1025', description: 'SMTP server URL for outgoing mail.' },
      { name: 'MAIL_FROM', required: true, example: `no-reply@${answers.projectName}.example`, description: 'Default sender address.' },
    )
  }
  if (answers.notifications.includes('webhook')) {
    env.push({ name: 'NOTIFICATION_WEBHOOK_URL', required: true, example: 'https://hooks.example.com/notify', description: 'Outbound webhook URL for SMS/WhatsApp/gateway delivery.' })
  }
  if (answers.telemetry === 'otel') {
    env.push(
      { name: 'OTEL_SERVICE_NAME', required: false, example: answers.projectName, description: 'Service name reported to OpenTelemetry.' },
      { name: 'OTEL_EXPORTER_OTLP_ENDPOINT', required: false, example: 'http://localhost:4318', description: 'OTLP HTTP collector endpoint.' },
    )
  }

  const processes: StackProcess[] = isStatic
    ? [{ name: 'static', command: isAstro ? 'bun run build' : 'bun fellow build --preset static', when: 'Build time — deploy static output to CDN/Workers.' }]
    : [
        {
          name: 'web',
          command: isAstro
            ? 'bun ./dist/server/entry.mjs'
            : answers.deploy === 'aot-binary'
              ? `./.output/aot/${answers.projectName}`
              : answers.deploy === 'compiled-binary'
                ? `./.output/compiled/${answers.projectName}`
                : 'bun .output/server/index.mjs',
          when: 'Always (scale horizontally behind a load balancer).',
        },
        ...(hasWorker ? [{ name: 'worker', command: 'bun fellow work', when: 'Required for background jobs, workflows and scheduled tasks.' }] : []),
      ]

  const buildCommand = isAstro
    ? 'bun run build'
    : answers.deploy === 'aot-binary'
      ? 'bun fellow build'
      : answers.deploy === 'bun-server'
        ? 'bun fellow build --profile production'
        : answers.deploy === 'compiled-binary'
          ? 'bun fellow build --profile compiled'
          : answers.deploy === 'static'
            ? 'bun fellow build --preset static'
            : 'bun fellow build'

  const startCommand = isAstro
    ? answers.deploy === 'cloudflare-static'
      ? 'bunx wrangler deploy'
      : 'bun run preview'
    : answers.deploy === 'aot-binary'
      ? `./.output/aot/${answers.projectName}`
      : answers.deploy === 'compiled-binary'
        ? `./.output/compiled/${answers.projectName}`
        : isStatic
          ? 'Serve `.output/public/` on any static host'
          : 'bun .output/server/index.mjs'

  const setup: string[] = [`cd ${answers.projectName}`, 'bun install']
  if (isVue || isReact) setup.push('bun fellow types')
  if (env.length > 0) setup.push('cp .env.example .env')
  if (answers.docker && (answers.database === 'postgres' || answers.cache === 'redis' || answers.storage === 's3')) {
    setup.push('docker compose up -d --wait')
  }
  if (answers.database === 'postgres' && !isAstro) setup.push('bun fellow migrate')
  // Who signs in first. The dashboard of operations comes with the template of several tenants.
  if (answers.auth === 'sessions' && !isAstro) {
    setup.push('bun fellow tenant:create acme --name "Acme"', `bun modules/accounts/seed.ts you@example.com acme${template === 'saas' ? ' accounts.operator' : ''}`)
  }
  if (hasApiKeys(answers) && isApi) {
    setup.push('bun fellow tenant:create acme --name "Acme"', 'bun fellow apikey:create first --tenant acme --permission health.whoami.read')
  }

  const verify: string[] = isAstro
    ? ['bun run build', 'bun run check']
    : ['bun fellow doctor', 'bun fellow check --tests']

  const run: string[] = isAstro
    ? ['bun run dev']
    : ['bun fellow dev', ...(hasWorker ? ['bun fellow work'] : [])]

  const rationales: string[] = [
    `Template "${template}" chosen for kind="${answers.kind}" and frontend="${answers.frontend}".`,
    answers.database === 'postgres'
      ? `PostgreSQL ${FELLOW_MANIFEST.requirements.postgresql} with a non-superuser role backs ${answers.tenancy === 'multi' ? 'forced row-level security for multi-tenant isolation, ' : ''}migrations and server state.`
      : 'No database configured: keeps deployment stateless and zero-maintenance.',
    ...(hasApiKeys(answers) ? ['API keys (`fellow apikey:create`) belong to one tenant, and enter only the routes that name a permission they have.'] : []),
    ...(answers.cache === 'postgres' ? ['PostgreSQL also holds the shared cache (`FELLOW_CACHE=postgres`) and carries live updates between processes: no cache server to run.'] : []),
    ...(answers.cache === 'redis' ? ['Cache server (Redis, Valkey or KiviDB) configured for shared state across processes (`FELLOW_CACHE=redis`).'] : []),
    ...(answers.storage === 's3' ? ['S3-compatible object storage selected for durable, byte-validated file uploads (`FELLOW_STORAGE=s3`).'] : []),
    ...(answers.storage === 'local' ? ['Local disk storage selected for tenant-scoped uploads on a single server.'] : []),
    ...(hasWorker ? [`Transactional PostgreSQL operations (${answers.operations.join(', ')}) run via \`fellow work\` with no separate message broker.`] : []),
    ...(answers.ask ? ['`@fellowframework/ask` included for on-device Q&A (`<fellow-ask>`) and WebMCP/MCP agent tools.'] : []),
  ]

  const limits: string[] = diagnostics.filter((d) => d.severity !== 'error').map((d) => d.message)
  if (isVue) limits.push('Vue SSR with hydration is opt-in (`ssr: true` in `app.ts`); declare `document` as well when exporting static HTML (`--preset static`).')

  return {
    schemaVersion: 1,
    fellow: FELLOW_MANIFEST.version,
    name: answers.projectName,
    template,
    answers,
    packages,
    env,
    processes,
    deploy: {
      target: answers.deploy,
      buildCommand,
      startCommand,
      notes: [
        ...(answers.deploy === 'aot-binary'
          ? [
              'Copy `.output/aot/public/` alongside the AOT executable.',
              'AOT builds only for the platform it runs on: run `fellow build` in CI or a container matching production. Pass `--trim` to shrink the binary (ignores `bunfig.toml`).',
              ...(hasWorker || answers.database === 'postgres'
                ? ['Migrations and `fellow work` are not inside the executable: keep `modules/`, `package.json` and `node_modules` in the release image to run `bun fellow migrate` / `bun fellow work`.']
                : []),
              ...(answers.telemetry === 'otel'
                ? ['Optional OpenTelemetry SDK packages loaded by computed `import()` are not bundled into single executables; use `--profile production` if you rely on `startTelemetry()`.']
                : []),
            ]
          : []),
        ...(answers.deploy === 'compiled-binary' ? ['Copy `.output/compiled/public/` alongside the compiled executable.'] : []),
        ...(answers.deploy === 'cloudflare-static' ? ['Static Astro sites run cleanly on Cloudflare Workers/Pages; do not use `@astrojs/cloudflare` under Bun.'] : []),
        ...(answers.database === 'postgres' ? ['Run `fellow migrate` before starting new application instances.'] : []),
      ],
    },
    commands: {
      create: `bunx @fellowframework/cli@latest new ${answers.projectName} --template ${template} --stack stack.json`,
      setup,
      verify,
      run,
    },
    rationales,
    limits,
  }
}

function diffBlueprints(current: StackBlueprint, next: StackBlueprint): StackEvolutionDiff {
  const existingPkgs = new Set(current.packages.map((p) => p.name))
  const existingEnv = new Set(current.env.map((e) => e.name))
  const packagesToAdd = next.packages.filter((p) => !existingPkgs.has(p.name))
  const envToAdd = next.env.filter((e) => !existingEnv.has(e.name))
  const appChanges: string[] = []
  const commands: string[] = []

  const runtimeAdd = packagesToAdd.filter((p) => !p.dev).map((p) => p.name)
  const devAdd = packagesToAdd.filter((p) => p.dev).map((p) => p.name)
  if (runtimeAdd.length) commands.push(`bun add ${runtimeAdd.join(' ')}`)
  if (devAdd.length) commands.push(`bun add -d ${devAdd.join(' ')}`)

  if (current.answers.auth !== 'sessions' && next.answers.auth === 'sessions') {
    commands.push('bun fellow make:auth --dry-run', 'bun fellow make:auth')
  }
  if (current.answers.auth !== 'oidc' && next.answers.auth === 'oidc') {
    commands.push('bun fellow make:auth --oidc --dry-run', 'bun fellow make:auth --oidc')
  }
  if (current.answers.tenancy !== 'multi' && next.answers.tenancy === 'multi') {
    appChanges.push('Enable `tenancy: { verifyStatus: true }` and `moduleActivation: true` in `app.ts`.')
    commands.push('bun fellow make:isolation <module> --dry-run', 'bun fellow make:contracts <module> --dry-run')
  }
  if (current.answers.knowledge === 'none' && next.answers.knowledge !== 'none') {
    const sources = next.answers.knowledge === 'docs' ? "['docs']" : "['docs', 'contracts']"
    appChanges.push(`Enable \`knowledge: { sources: ${sources}, access: 'authenticated' }\` in \`app.ts\`.`)
  }
  if (next.answers.notifications.some((c) => !current.answers.notifications.includes(c))) {
    appChanges.push(`Configure notification channels (${next.answers.notifications.join(', ')}) via \`configureNotifications\` inside \`app.ts\` \`boot()\`.`)
  }
  if (next.answers.operations.includes('jobs') && !current.answers.operations.includes('jobs')) {
    commands.push('bun fellow make:job <module>.<name> --dry-run')
  }
  if (next.answers.operations.includes('workflows') && !current.answers.operations.includes('workflows')) {
    commands.push('bun fellow make:workflow <module>.<name> --dry-run')
  }
  if (next.answers.operations.includes('schedules') && !current.answers.operations.includes('schedules')) {
    commands.push('bun fellow make:schedule <module>.<name> --job <module>.<job> --dry-run')
  }
  if (next.answers.operations.includes('realtime') && !current.answers.operations.includes('realtime')) {
    commands.push('bun fellow make:channel <module>.<resource> --dry-run')
  }
  if (envToAdd.length > 0) {
    appChanges.push(`Add ${envToAdd.map((e) => e.name).join(', ')} to \`.env.example\` and \`.env\`.`)
  }
  commands.push('bun fellow doctor', 'bun fellow check --tests')

  return { packagesToAdd, envToAdd, appChanges, commands }
}

/**
 * Deterministic Fellow Stack Advisor: given partial answers (and optionally an existing project's stack),
 * returns the next plain-language questions to ask, validates compatibility with `FW-STACK-*` diagnostics,
 * and computes a complete, actionable `StackBlueprint`.
 */
export function planStack(input: StackPlanInput = {}): StackPlanResult {
  const merged: Partial<StackAnswers> = input.current ? { ...input.current.answers, ...input.answers } : { ...input.answers }
  const remaining = stackQuestions(merged, input.current)
  const resolved = resolveStackAnswers(merged)
  const diagnostics = validateStack(resolved)
  const hasError = diagnostics.some((d) => d.severity === 'error')

  if (hasError) {
    return {
      status: 'invalid',
      answers: merged,
      missing: remaining.map((q) => q.id),
      nextQuestions: remaining.slice(0, 4),
      blueprint: null,
      diagnostics,
    }
  }

  const blueprint = buildBlueprint(resolved, diagnostics)
  if (input.unknown?.length) {
    diagnostics.push({
      id: 'FW-STACK-008',
      severity: 'warning',
      rule: 'stack-answers-known',
      message: `Not an answer, and not used: ${input.unknown.map((key) => `"${key}"`).join(', ')}.`,
      suggestion: input.unknown.includes('template')
        ? `The template comes from \`kind\`: ${STACK_KINDS.map((kind) => `"${kind}"`).join(', ')}.`
        : `The answers are: ${[...ANSWERS].join(', ')}.`,
    })
  }
  const diff = input.current ? diffBlueprints(input.current, blueprint) : undefined
  const status: StackPlanResult['status'] = input.useDefaults || remaining.length === 0 ? 'ready' : 'needs-input'

  return {
    status,
    answers: merged,
    missing: remaining.map((q) => q.id),
    nextQuestions: status === 'ready' ? [] : remaining.slice(0, 4),
    blueprint,
    ...(diff ? { diff } : {}),
    diagnostics,
  }
}

/** Renders a concise ADR markdown document (`docs/adr/0001-stack.md`) explaining the chosen stack. */
export function renderStackAdr(blueprint: StackBlueprint): string {
  const { answers } = blueprint
  return [
    `# ADR 0001 — Initial stack for ${blueprint.name}`,
    '',
    `**Status:** accepted. **Fellow:** ${blueprint.fellow}.`,
    '',
    '## Context',
    `Selected through Fellow Stack Advisor for a \`${answers.kind}\` project (\`template: ${blueprint.template}\`).`,
    '',
    '## Decision',
    `- **Front end:** ${answers.frontend}`,
    `- **Database:** ${answers.database}`,
    `- **Tenancy:** ${answers.tenancy}`,
    `- **Authentication:** ${answers.auth}`,
    `- **Cache:** ${answers.cache}`,
    `- **Storage:** ${answers.storage}`,
    `- **Notifications:** ${answers.notifications.length ? answers.notifications.join(', ') : 'none'}`,
    `- **Operations:** ${answers.operations.length ? answers.operations.join(', ') : 'none'}`,
    `- **Knowledge / Ask:** ${answers.knowledge} / ${answers.ask ? 'enabled' : 'off'}`,
    `- **Deployment:** ${blueprint.deploy.target} (${answers.scale})`,
    `- **AI assistants:** ${answers.assistants.length ? answers.assistants.map((a) => `${a} (\`${ASSISTANT_FILES[a]}\`)`).join(', ') : 'none'}`,
    '',
    '### Packages',
    ...blueprint.packages.map((pkg) => `- \`${pkg.name}\`${pkg.dev ? ' (dev)' : ''}: ${pkg.reason}`),
    '',
    '### Rationale',
    ...blueprint.rationales.map((line) => `- ${line}`),
    ...(blueprint.limits.length ? ['', '## Honest limits to keep in mind', ...blueprint.limits.map((line) => `- ${line}`)] : []),
    '',
  ].join('\n')
}

/**
 * Renders lean, stack-tailored permanent instruction files for the selected AI coding assistants
 * (`CLAUDE.md`, `AGENTS.md`, `QWEN.md`, `GEMINI.md`), following 2026 context-engineering principles:
 * concise facts only, progressive disclosure via CLI/MCP, no duplicated validator rules, single source of truth.
 * `recorded`: the project has the files that say why its stack is this one (`fellow new --stack`). Default: true.
 */
export function renderInstructionFiles(blueprint: StackBlueprint, { recorded = true }: { recorded?: boolean } = {}): { path: string; content: string }[] {
  const { answers, template } = blueprint
  const selected = answers.assistants
  if (selected.length === 0) return []

  const isAstro = template === 'astro'
  const isReact = answers.frontend === 'react'
  const isApi = template === 'api'
  const stackParts = [
    'Bun only (no Node.js, no Vite)',
    isAstro ? 'Astro (`@fellowframework/astro`)' : 'Nitro 3',
    ...(answers.frontend === 'vue' ? ['Vue 3 (Inertia v3)'] : isReact ? ['React 19.3 (Inertia v3, `@fellowframework/react`)'] : isApi ? ['headless API'] : []),
    answers.database === 'postgres' ? `${PG} (non-superuser role, RLS)` : 'no database',
    ...(answers.tenancy === 'multi' ? ['multi-tenant'] : []),
    ...(answers.cache === 'redis' ? ['cache server (Redis protocol)'] : answers.cache === 'postgres' ? ['shared cache in PostgreSQL'] : []),
    ...(answers.storage === 's3' ? ['S3 storage'] : answers.storage === 'local' ? ['local storage'] : []),
    ...(answers.ask ? ['`@fellowframework/ask`'] : []),
  ]

  // The hooks of `fellow agent:setup` run it in these tools. The others have only this line.
  const endsChecked = (command: string) =>
    `- \`${command}\` passes before you end. In ${selected.includes('claude') ? 'Claude Code and ' : ''}Antigravity it runs by itself on what you changed, and sends you back while it does not.`

  const commands = isAstro
    ? [
        '- `bun run dev` / `bun run build` / `bun run check` (`fellow docs:check dist`)',
        '- `bun fellow docs astro` — Astro integration reference',
        `- \`bun fellow stack --json\` — inspect or evolve ${recorded ? '`.fellow/stack.json`' : 'the stack of this project'}`,
      ]
    : [
        '- `bun fellow intel --json` / `bun fellow context "<terms>" --pack --json` — inspect stack, contracts and code on demand',
        '- `bun fellow inspect <file> --refs --json` — resolved types of a file\'s exports and where each is used, from the compiler',
        '- `bun fellow help --json` / `bun fellow docs <topic>` / `bun fellow skills` — live CLI reference and workflows',
        ...(isApi || isReact ? ['- `bun fellow openapi` — OpenAPI 3.2.1 contract derived from routes'] : []),
        ...(answers.database === 'postgres' ? ['- `bun fellow migrate` — apply SQL migrations (`--dry-run` first)'] : []),
        '- `bun fellow doctor` and `bun fellow check --tests` — verify environment, architecture rules, types and tests',
        '- `bun fellow mcp` — stdio MCP server (declared in `.mcp.json`)',
      ]

  const boundaries = isAstro
    ? [
        '- Keep framework facts driven by `virtual:fellow` (`manifest`, `version`, `fill`) instead of hardcoding them.',
        `- Check ${recorded ? '`.fellow/stack.json` and `docs/adr/0001-stack.md`' : '`bun fellow stack --json`'} before changing hosting or adding server endpoints.`,
        endsChecked('bun fellow check'),
        '- Scoped rules (`.agents/rules/`), skills (`.agents/skills/`), subagents (`.agents/agents/`) and hooks (`.agents/hooks.json`) extend this file; verify with `bun fellow agent:check`.',
      ]
    : [
        '- Prefer `bun fellow make:* --dry-run` before writing new modules, routes or resources; let `fellow check --tests` enforce architecture and types.',
        `- ${recorded ? 'Read `.fellow/stack.json` and `docs/adr/0001-stack.md` for active stack decisions; evolve' : 'Evolve'} services via \`bun fellow stack --json\`.`,
        '- Scoped rules (`.agents/rules/`), skills (`.agents/skills/`), subagents (`.agents/agents/`) and hooks (`.agents/hooks.json`) extend this file; verify with `bun fellow agent:check`.',
        '- Never run `fellow approve` or bypass approvals: stop and ask a human before destructive migrations, auth/secret changes or production deploys.',
        endsChecked('bun run check'),
      ]

  const canonical = [
    `# ${blueprint.name}`,
    '',
    `Fellow Framework (\`${template}\`): ${stackParts.join(' · ')}.`,
    '',
    '## Commands (progressive disclosure — prefer `--json`)',
    ...commands,
    '',
    '## Working boundaries',
    ...boundaries,
    '',
  ].join('\n')

  // Single source of truth: put the canonical lean body in AGENTS.md when Codex is included (or the first selected
  // assistant's file otherwise), and link every other selected tool via its native include syntax.
  // Note: Antigravity loads AGENTS.md natively and uses `@[label](path)` to inline other files (`@CLAUDE.md` only resolves path).
  const primary: StackAssistant = selected.includes('codex') ? 'codex' : selected[0]!
  const primaryPath = ASSISTANT_FILES[primary]
  const out: { path: string; content: string }[] = [{ path: primaryPath, content: canonical }]
  for (const assistant of selected) {
    if (assistant === primary) continue
    const link = assistant === 'gemini' && primaryPath !== 'AGENTS.md' ? `@[Project Instructions](${primaryPath})\n` : `@${primaryPath}\n`
    out.push({ path: ASSISTANT_FILES[assistant], content: link })
  }
  return out
}
