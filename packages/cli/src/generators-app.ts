import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Diagnostic } from '@fellowframework/core'
import { OIDC_ENV } from '@fellowframework/core/stack'
import { GENERATOR_OPTIONS, addPermissions, migrationPath, activatesPerTenant, requireModule } from './generators'
import { FIELD_TYPES, FIELD_TYPE_HELP, assertIdentifier, camel, parseFields, pascal, resourceNames, words, type Field, type ResourceNames } from './names'
import { executePlan, type PlannedFile } from './plan'
import { UsageError, requireArg, type Command } from './runtime'

const fieldsOption = { name: 'fields', type: 'string' as const, description: `Comma-separated fields: name:type[?] (? makes it nullable). Types: ${FIELD_TYPE_HELP}.` }

function splitName(value: string, parts: number, shape: string): string[] {
  const out = value.split('.')
  if (out.length !== parts || out.some((part) => !part)) throw new UsageError(`Expected ${shape}, got "${value}".`)
  for (const part of out) assertIdentifier(part, 'Name')
  return out
}

// ── Factories ──────────────────────────────────────────────────────────────

const SAMPLE: Record<Field['type'], (name: string) => string> = {
  string: (name) => `\`${pascal(name)} \${sequence}\``,
  text: (name) => `\`${words(name)} \${sequence}\``,
  int: () => 'sequence',
  number: () => 'sequence * 1.5',
  bool: () => 'sequence % 2 === 0',
  uuid: () => 'crypto.randomUUID()',
  timestamp: () => 'new Date(Date.UTC(2026, 0, sequence))',
  strings: (name) => `[\`${words(name)} \${sequence}\`]`,
  uuids: () => '[crypto.randomUUID()]',
  json: () => '{ sequence }',
}

export function factoryFile(n: ResourceNames, fields: Field[]): PlannedFile {
  return {
    path: `modules/${n.module}/factories/${n.entity}.ts`,
    content: `import { defineFactory } from '@fellowframework/core'
import ${n.entityVar}Entity from '../entities/${n.entity}'

/** Deterministic test data for ${n.module}.${n.entity}. Rows are always created in the current tenant. */
export default defineFactory(${n.entityVar}Entity, ({ sequence }) => ({
${fields.map((field) => `  ${field.name}: ${field.nullable ? 'null as string | null' : SAMPLE[field.type](field.name)},`).join('\n')}
}))
`,
  }
}

// ── Pages ──────────────────────────────────────────────────────────────────

export type PageFrontend = 'vue' | 'react'
export type UiLocale = 'en' | 'pt-BR' | 'es'

export interface UiCopy {
  create: string
  loading: string
  loadingLower: string
  empty: (entities: string) => string
  previous: string
  page: string
  next: string
  signIn: string
  email: string
  password: string
  welcomeVue: string
  welcomeReact: string
  apiStatus: string
  signedInAs: string
}

export const UI_COPY: Record<UiLocale, UiCopy> = {
  en: {
    create: 'Create',
    loading: 'Loading…',
    loadingLower: 'loading…',
    empty: (entities) => `No ${entities} yet.`,
    previous: 'Previous',
    page: 'Page',
    next: 'Next',
    signIn: 'Sign in',
    email: 'E-mail',
    password: 'Password',
    welcomeVue: 'Fellow Framework is running. Pages live in <code>modules/*/pages</code>, contracts in <code>modules/*/routes</code>.',
    welcomeReact: 'React 19.3 + Inertia v3 running on Fellow Framework (Bun.build + Nitro 3, no Vite).',
    apiStatus: 'API status:',
    signedInAs: 'Signed in as',
  },
  'pt-BR': {
    create: 'Criar',
    loading: 'Carregando…',
    loadingLower: 'carregando…',
    empty: (entities) => `Nenhum registro de ${entities} ainda.`,
    previous: 'Anterior',
    page: 'Página',
    next: 'Próxima',
    signIn: 'Entrar',
    email: 'E-mail',
    password: 'Senha',
    welcomeVue: 'Aplicação Fellow Framework em execução. Telas ficam em <code>modules/*/pages</code> e contratos em <code>modules/*/routes</code>.',
    welcomeReact: 'React 19.3 + Inertia v3 rodando no Fellow Framework (Bun.build + Nitro 3, sem Vite).',
    apiStatus: 'Status da API:',
    signedInAs: 'Conectado como',
  },
  es: {
    create: 'Crear',
    loading: 'Cargando…',
    loadingLower: 'cargando…',
    empty: (entities) => `Aún no hay registros de ${entities}.`,
    previous: 'Anterior',
    page: 'Página',
    next: 'Siguiente',
    signIn: 'Iniciar sesión',
    email: 'Correo electrónico',
    password: 'Contraseña',
    welcomeVue: 'Aplicación Fellow Framework en ejecución. Las vistas viven en <code>modules/*/pages</code> y los contratos en <code>modules/*/routes</code>.',
    welcomeReact: 'React 19.3 + Inertia v3 ejecutándose en Fellow Framework (Bun.build + Nitro 3, sin Vite).',
    apiStatus: 'Estado de la API:',
    signedInAs: 'Conectado como',
  },
}

/** Resolves UI locale from an explicit `--locale` flag, `fellow.json` (`locale`), or `index.html` (`lang=`). Defaults to `en`. */
export function detectLocale(root: string, explicit?: string): UiLocale {
  const normalize = (value?: string): UiLocale | null => {
    if (!value) return null
    const lower = value.trim().toLowerCase()
    if (lower === 'en' || lower.startsWith('en-')) return 'en'
    if (lower === 'pt' || lower.startsWith('pt-')) return 'pt-BR'
    if (lower === 'es' || lower.startsWith('es-')) return 'es'
    return null
  }
  if (explicit) {
    const parsed = normalize(explicit)
    if (!parsed) throw new UsageError(`Unsupported locale "${explicit}". Supported: en, pt-BR, es.`)
    return parsed
  }
  const fellowJson = join(root, 'fellow.json')
  if (existsSync(fellowJson)) {
    try {
      const cfg = JSON.parse(readFileSync(fellowJson, 'utf8')) as { locale?: string }
      const parsed = normalize(cfg.locale)
      if (parsed) return parsed
    } catch {}
  }
  const indexHtml = join(root, 'index.html')
  if (existsSync(indexHtml)) {
    try {
      const match = /<html[^>]*\blang=["']([^"']+)["']/i.exec(readFileSync(indexHtml, 'utf8'))
      const parsed = normalize(match?.[1])
      if (parsed) return parsed
    } catch {}
  }
  return 'en'
}

/**
 * Infers fields from an existing entity file (`modules/<module>/entities/<entity>.ts`) so
 * `fellow make:factory <module>.<entity>` works without repeating `--fields`.
 */
export function inferFieldsFromEntity(entityFile: string): Field[] {
  if (!existsSync(entityFile)) return []
  const code = readFileSync(entityFile, 'utf8')
  const blockMatch =
    /InputSchema\s*=\s*z\.object\(\s*\{([\s\S]*?)\}\s*\)/.exec(code) ??
    /Schema\s*=\s*z\.object\(\s*\{([\s\S]*?)\}\s*\)/.exec(code)
  if (!blockMatch) return []
  const skip = new Set(['id', 'tenant_id', 'created_at', 'updated_at'])
  const fields: Field[] = []
  for (const rawLine of blockMatch[1]!.split('\n')) {
    const line = rawLine.trim()
    if (!line || line.startsWith('//') || line.startsWith('/*')) continue
    const m = /^([a-zA-Z_][a-zA-Z0-9_]*)\s*:\s*(.+?)(?:,\s*)?$/.exec(line)
    if (!m) continue
    const [, name, expr] = m
    if (!name || !expr || skip.has(name)) continue
    const nullable = /\.nullable\s*\(/.test(expr) || /\.optional\s*\(/.test(expr)
    let type: Field['type'] = 'string'
    // Lists and JSON first: their item schemas (z.uuid(), z.string()) would match the scalar rules below.
    if (/^z\.array\s*\(/.test(expr)) type = /uuid\s*\(/.test(expr) ? 'uuids' : /^z\.array\s*\(\s*z\.string\s*\(/.test(expr) ? 'strings' : 'json'
    else if (/^z\.(?:union\s*\(\s*\[\s*z\.record|record|json)\s*\(/.test(expr)) type = 'json'
    else if (/z\.uuid\s*\(|\.uuid\s*\(/.test(expr)) type = 'uuid'
    else if (/z\.boolean\s*\(/.test(expr)) type = 'bool'
    else if (/z\.int(?:32)?\s*\(|z\.coerce\.int\s*\(|z\.number\s*\([^)]*\)[^,]*\.int\s*\(|z\.coerce\.number\s*\([^)]*\)[^,]*\.int\s*\(/.test(expr)) type = 'int'
    else if (/z\.number\s*\(|z\.coerce\.number\s*\(/.test(expr)) type = 'number'
    else if (/z\.(?:coerce\.)?date\s*\(|\.datetime\s*\(/.test(expr)) type = 'timestamp'
    else if (/\.max\s*\(\s*(?:[2-9]\d{3}|\d{5,})\s*\)/.test(expr) || /^z\.string\s*\(\s*\)(?:\.nullable\(\)|\.optional\(\))*$/.test(expr)) type = 'text'
    fields.push({ name, type, nullable })
  }
  return fields
}

/** Detects whether the project uses `@fellowframework/react` or `@fellowframework/vue` for Inertia pages. */
export function detectFrontend(root: string): PageFrontend {
  const pkgPath = join(root, 'package.json')
  if (existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as { dependencies?: Record<string, string>; devDependencies?: Record<string, string> }
      const deps = { ...pkg.dependencies, ...pkg.devDependencies }
      if ('@fellowframework/react' in deps || '@inertiajs/react' in deps) return 'react'
      if ('@fellowframework/vue' in deps || '@inertiajs/vue3' in deps || 'vue' in deps) return 'vue'
      if ('react' in deps) return 'react'
    } catch {}
  }
  return 'vue'
}

/** An API: nothing of it shows a page, so there is no login page either. */
function isHeadless(root: string): boolean {
  if (!existsSync(join(root, 'package.json')) || existsSync(join(root, 'index.html'))) return false
  try {
    const { dependencies = {}, devDependencies = {} } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as Record<'dependencies' | 'devDependencies', Record<string, string> | undefined>
    return '@fellowframework/core' in dependencies && !Object.keys({ ...dependencies, ...devDependencies }).some((name) => /^(?:vue|react|@inertiajs\/.+|@fellowframework\/(?:vue|react))$/.test(name))
  } catch {
    return false
  }
}

/** What a field starts from in a form: `null` is a field with nothing in it, and is what it is again when somebody clears it. */
function initialValue(field: Field): string {
  if (field.nullable) return 'null'
  const values: Record<Field['type'], string> = { string: "''", text: "''", uuid: "''", timestamp: 'null', int: 'null', number: 'null', bool: 'false', strings: '[]', uuids: '[]', json: '{}' }
  return values[field.type]
}

const labelOf = (field: Field) => pascal(field.name).replace(/([a-z])([A-Z])/g, '$1 $2')
/** Without `step` a browser refuses decimals. */
const numberType = (field: Field) => (field.type === 'number' ? 'type="number" step="any"' : 'type="number"')

function reactInputFor(field: Field): string {
  const val = `form.data.${field.name}`
  const text = field.nullable ? `${val} ?? ''` : val
  const set = (value: string) => `onChange={(e) => form.setData('${field.name}', ${value})}`
  const controls: Record<Field['type'], string> = {
    string: `<input type="text" value={${text}} ${set('e.target.value')} />`,
    uuid: `<input type="text" value={${text}} ${set('e.target.value')} />`,
    text: `<textarea rows={3} value={${text}} ${set('e.target.value')} />`,
    int: `<input ${numberType(field)} value={${val} ?? ''} ${set("e.target.value === '' ? null : Number(e.target.value)")} />`,
    number: `<input ${numberType(field)} value={${val} ?? ''} ${set("e.target.value === '' ? null : Number(e.target.value)")} />`,
    bool: `<input type="checkbox" checked={${field.nullable ? `${val} === true` : val}} ${set('e.target.checked')} />`,
    timestamp: `<input type="datetime-local" value={localDateTime(${val})} ${set('dateTimeOf(e)')} />`,
    // Split and joined on the same comma, so typing "a, b" round-trips; the schema trims each item.
    strings: `<input type="text" placeholder="a, b" value={(${field.nullable ? `${val} || []` : val}).join(',')} ${set("e.target.value === '' ? [] : e.target.value.split(',')")} />`,
    uuids: `<input type="text" placeholder="a, b" value={(${field.nullable ? `${val} || []` : val}).join(',')} ${set("e.target.value === '' ? [] : e.target.value.split(',')")} />`,
    json: `<textarea rows={4} value={typeof ${val} === 'string' ? ${val} : JSON.stringify(${val})} ${set('parseJson(e.target.value)')} />`,
  }
  return `          <label>
            <span>${labelOf(field)}</span>
            ${controls[field.type]}
            {form.errors.${field.name} && <small className="error">{form.errors.${field.name}}</small>}
          </label>`
}

function inputFor(field: Field): string {
  const model = `form.data.${field.name}`
  const typed = (tag: string) => `($event.target as ${tag}).value`
  // Split and joined on the same comma, so typing "a, b" round-trips; the schema trims each item.
  const list = `<input :value="(${field.nullable ? `${model} || []` : model}).join(',')" type="text" placeholder="a, b" @input="${model} = ${typed('HTMLInputElement')} === '' ? [] : ${typed('HTMLInputElement')}.split(',')" />`
  const controls: Record<Field['type'], string> = {
    string: `<input v-model="${model}" type="text" />`,
    uuid: `<input v-model="${model}" type="text" />`,
    text: `<textarea v-model="${model}" rows="3" />`,
    int: `<input v-model.number="${model}" ${numberType(field)} />`,
    number: `<input v-model.number="${model}" ${numberType(field)} />`,
    bool: `<input v-model="${model}" type="checkbox" />`,
    timestamp: `<input :value="localDateTime(${model})" type="datetime-local" @input="${model} = dateTimeOf($event)" />`,
    strings: list,
    uuids: list,
    json: `<textarea :value="typeof ${model} === 'string' ? ${model} : JSON.stringify(${model})" rows="4" @input="${model} = parseJson(${typed('HTMLTextAreaElement')})" />`,
  }
  return `      <label>
        <span>${labelOf(field)}</span>
        ${controls[field.type]}
        <small v-if="form.errors.${field.name}" class="error">{{ form.errors.${field.name} }}</small>
      </label>`
}

/** Kept as text until it parses, so the schema reports invalid JSON instead of the field losing what was typed. */
const PARSE_JSON = `/** The value of a JSON field: what the text says once it is valid JSON, and the text itself until then, for the schema to refuse. */
function parseJson(text: string): any {
  try {
    return JSON.parse(text)
  } catch {
    return text
  }
}`

/** Index page of a resource: paginated list and a create form validated by the shared schema. */
export function resourcePageFiles(n: ResourceNames, fields: Field[], frontend: PageFrontend = 'vue', locale: UiLocale = 'en'): PlannedFile[] {
  const copy = UI_COPY[locale]
  const route = `${n.module}.${n.entities}`
  const perm = `${n.module}.${n.entity}`
  const display = fields.find((field) => field.type === 'string')?.name ?? 'id'
  const json = fields.some((field) => field.type === 'json')
  const helpers = [...(fields.some((field) => field.type === 'timestamp') ? ['dateTimeOf'] : []), 'Head', ...(fields.some((field) => field.type === 'timestamp') ? ['localDateTime'] : []), 'useAuth', 'useForm', 'usePagination'].join(', ')
  const pageRoute: PlannedFile = {
    path: `modules/${n.module}/routes/${n.entities}.index.ts`,
    content: `import { definePage, z } from '@fellowframework/core'

export default definePage({
  id: '${route}.index',
  path: '/${n.module}/${n.entities}',
  component: '${n.module}/${n.entities}/Index',
  summary: '${pascal(n.entities)} list',
  props: z.object({ title: z.string() }),
  access: { permission: '${perm}.read' },
  tenant: 'required',
  handler: () => ({ title: '${pascal(n.entities)}' }),
})
`,
  }
  if (frontend === 'react') {
    return [
      pageRoute,
      {
        path: `modules/${n.module}/pages/${n.entities}/Index.tsx`,
        content: `import { ${helpers} } from '@fellowframework/react'
import { ${n.entityVar}InputSchema } from '~/modules/${n.module}/entities/${n.entity}'
import { api } from '~/src/fellow.gen'
${json ? `\n${PARSE_JSON}\n` : ''}
export default function Index({ title }: { title: string }) {
  const { can } = useAuth()
  const list = usePagination(api, '${route}.list', { limit: 20 })
  const form = useForm(
    api,
    '${route}.create',
    { ${fields.map((field) => `${field.name}: ${initialValue(field)}`).join(', ')} },
    {
      schema: ${n.entityVar}InputSchema,
      onSuccess: () => {
        form.reset()
        void list.refresh()
      },
    },
  )

  return (
    <>
      <Head title={title} />
      <main className="page">
        <h1>{title}</h1>

        {can('${perm}.create') && (
          <form
            className="card"
            onSubmit={(e) => {
              e.preventDefault()
              void form.submit()
            }}
          >
${fields.map(reactInputFor).join('\n')}
            {form.errors._ && <p className="error">{form.errors._}</p>}
            <button type="submit" disabled={form.processing}>${copy.create}</button>
          </form>
        )}

        {list.loading ? (
          <p>${copy.loading}</p>
        ) : list.error ? (
          <p className="error">{list.error.message}</p>
        ) : list.items.length === 0 ? (
          <p>${copy.empty(words(n.entities))}</p>
        ) : (
          <ul className="list">
            {list.items.map((item) => (
              <li key={item.id}>{item.${display}}</li>
            ))}
          </ul>
        )}

        <nav className="pager">
          <button disabled={!list.hasPrevious} onClick={list.previous}>${copy.previous}</button>
          <span>${copy.page} {list.page}</span>
          <button disabled={!list.hasNext} onClick={list.next}>${copy.next}</button>
        </nav>
      </main>
    </>
  )
}
`,
      },
    ]
  }
  return [
    pageRoute,
    {
      path: `modules/${n.module}/pages/${n.entities}/Index.vue`,
      content: `<script setup lang="ts">
import { ${helpers} } from '@fellowframework/vue'
import { ${n.entityVar}InputSchema } from '~/modules/${n.module}/entities/${n.entity}'
import { api } from '~/src/fellow.gen'

defineProps<{ title: string }>()

const { can } = useAuth()
const list = usePagination(api, '${route}.list', { limit: 20 })
const form = useForm(
  api,
  '${route}.create',
  { ${fields.map((field) => `${field.name}: ${initialValue(field)}`).join(', ')} },
  {
    schema: ${n.entityVar}InputSchema,
    onSuccess: () => {
      form.reset()
      list.refresh()
    },
  },
)${json ? `\n\n${PARSE_JSON}` : ''}
</script>

<template>
  <Head :title="title" />
  <main class="page">
    <h1>{{ title }}</h1>

    <form v-if="can('${perm}.create')" class="card" @submit.prevent="form.submit()">
${fields.map(inputFor).join('\n')}
      <p v-if="form.errors._" class="error">{{ form.errors._ }}</p>
      <button type="submit" :disabled="form.processing.value">${copy.create}</button>
    </form>

    <p v-if="list.loading.value">${copy.loading}</p>
    <p v-else-if="list.error.value" class="error">{{ list.error.value.message }}</p>
    <p v-else-if="list.items.value.length === 0">${copy.empty(words(n.entities))}</p>
    <ul v-else class="list">
      <li v-for="item in list.items.value" :key="item.id">{{ item.${display} }}</li>
    </ul>

    <nav class="pager">
      <button :disabled="!list.hasPrevious.value" @click="list.previous()">${copy.previous}</button>
      <span>${copy.page} {{ list.page.value }}</span>
      <button :disabled="!list.hasNext.value" @click="list.next()">${copy.next}</button>
    </nav>
  </main>
</template>
`,
    },
  ]
}

function pageFiles(
  pageTarget: string,
  frontend: PageFrontend = 'vue',
  options: { path?: string; component?: string; root?: string } = {},
): PlannedFile[] {
  const segments = pageTarget.split('/')
  const [module, ...rest] = segments
  if (!module || rest.length === 0) throw new UsageError(`Expected <module>/<Path>, got "${pageTarget}".`)
  assertIdentifier(module, 'Module')
  for (const segment of rest) if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(segment)) throw new UsageError(`Invalid page path segment "${segment}".`)
  const slug = rest.map((segment) => segment.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase())
  const id = `${module}.${slug.join('.')}`
  const inferredPath = `/${module}/${slug.filter((part) => part !== 'index').join('/')}`.replace(/\/$/, '') || `/${module}`
  const path = options.path ?? inferredPath
  if (!path.startsWith('/')) throw new UsageError(`--path must start with "/", got "${path}".`)

  const component = options.component ?? pageTarget
  const compSegments = component.split('/')
  const [compModule, ...compRest] = compSegments
  if (!compModule || compRest.length === 0) throw new UsageError(`--component must be <module>/<Path>, got "${component}".`)
  assertIdentifier(compModule, 'Component module')
  for (const segment of compRest) if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(segment)) throw new UsageError(`Invalid component segment "${segment}".`)

  const paramNames = [...path.matchAll(/:([A-Za-z_][A-Za-z0-9_]*)/g)].map((match) => match[1]!)
  const inputBlock =
    paramNames.length > 0
      ? `  input: { params: z.object({ ${paramNames.map((param) => `${param}: z.string().min(1)`).join(', ')} }) },\n`
      : ''
  const sampleParams = paramNames.length > 0 ? `params: { ${paramNames.map((param) => `${param}: 'sample'`).join(', ')} }, ` : ''
  const activate = options.root !== undefined && activatesPerTenant(options.root, module)

  const file = `${slug.join('.')}.page.ts`
  const pageName = compRest.at(-1)!
  const componentExt = frontend === 'react' ? 'tsx' : 'vue'
  const componentPath = `modules/${compModule}/pages/${compRest.join('/')}.${componentExt}`
  const altComponentPath = `modules/${compModule}/pages/${compRest.join('/')}.${frontend === 'react' ? 'vue' : 'tsx'}`
  const reuseExistingComponent =
    options.component !== undefined &&
    options.root !== undefined &&
    (existsSync(join(options.root, componentPath)) || existsSync(join(options.root, altComponentPath)))

  const componentFile: PlannedFile =
    frontend === 'react'
      ? {
          path: componentPath,
          content: `import { Head } from '@fellowframework/react'

export default function ${pageName}({ title }: { title: string }) {
  return (
    <>
      <Head title={title} />
      <main className="page">
        <h1>{title}</h1>
      </main>
    </>
  )
}
`,
        }
      : {
          path: componentPath,
          content: `<script setup lang="ts">
import { Head } from '@fellowframework/vue'

defineProps<{ title: string }>()
</script>

<template>
  <Head :title="title" />
  <main class="page">
    <h1>{{ title }}</h1>
  </main>
</template>
`,
        }
  return [
    {
      path: `modules/${module}/routes/${file}`,
      content: `import { definePage, z } from '@fellowframework/core'

export default definePage({
  id: '${id}',
  path: '${path}',
  component: '${component}',
${inputBlock}  props: z.object({ title: z.string() }),
  access: 'authenticated',
  tenant: 'required',
  handler: () => ({ title: '${pageName}' }),
})
`,
    },
    ...(reuseExistingComponent ? [] : [componentFile]),
    {
      path: `modules/${module}/tests/${slug.join('.')}.page.test.ts`,
      content: `import { afterAll, beforeAll, expect, test } from 'bun:test'
import { getApp } from '@fellowframework/core'
import { createTestApp, testIdentity, type TestApp } from '@fellowframework/core/testing'

let app: TestApp
beforeAll(async () => {
  app = await createTestApp(${activate ? '{ migrate: true }' : ''})
})
afterAll(() => app.close())

test('${id} renders ${component} for an authenticated identity', async () => {
${activate ? `  const identity = testIdentity()\n  await app.activate(identity.tenantId!, '${module}')\n` : ''}  const response = await app.call('${id}', { ${sampleParams}${activate ? 'identity' : 'identity: testIdentity()'}, headers: { 'x-inertia': 'true' } })
  expect(response.status).toBe(200)
  expect(response.body.component).toBe('${component}')
})

test('${id} rejects anonymous visits', async () => {
  const response = await app.call('${id}', { ${sampleParams}headers: { 'x-inertia': 'true' } })
  // With \`loginPath\` in app.ts the visit is sent to the login page (409 + X-Inertia-Location); without it, 401.
  const loginPath = getApp().loginPath
  if (loginPath) {
    expect(response.status).toBe(409)
    expect(response.headers.get('x-inertia-location')).toStartWith(\`\${loginPath}?redirect=\`)
  } else {
    expect(response.status).toBe(401)
  }
})
`,
    },
  ]
}

// ── Accounts (authentication) ──────────────────────────────────────────────

export interface AppFile {
  /** It has tenants. Default: true. */
  tenancy?: boolean
  /** Modules are turned on for each tenant, and what a tenant has is locked too. */
  activation?: boolean
  /** People sign in with the module `accounts`. */
  sessions?: boolean
  /** Integrations enter with the API keys of a tenant. */
  keys?: boolean
  /** Every route answers a number of times a minute to each caller. */
  limits?: boolean
  /** The operations dashboard answers, for who has the role of the module `accounts` that opens it. */
  dashboard?: boolean
  /** Where a visit to a page without signing in goes. */
  loginPath?: string
  /** More names of `@fellowframework/core`, and more fields of `defineApp`. */
  imports?: string[]
  fields?: string[]
}

/** `app.ts` of a new application, whichever way it is made. */
export function appFile({ tenancy = true, activation = false, sessions = false, keys = false, limits = false, dashboard = false, loginPath, imports = [], fields = [] }: AppFile = {}): string {
  return [
    `import { ${[...(keys ? ['apiKeyBearer'] : []), 'defineApp', ...(limits ? ['rateLimit'] : []), ...imports].join(', ')} } from '@fellowframework/core'`,
    ...(sessions ? ["import { currentMembership } from './modules/accounts/public'"] : []),
    '',
    '// Application-level configuration: global middleware, shared page props, notification channels.',
    'export default defineApp({',
    ...(activation
      ? ['  // `fellow build` refuses code that gives more access than a person approved with `fellow approve`, and the commands', '  // that change what a tenant has ask first.', "  approvals: ['auth.change', 'entitlement.change'],"]
      : ['  // `fellow build` refuses code that gives more access than a person approved with `fellow approve`.', "  approvals: ['auth.change'],"]),
    '  // What an `atomic` route changes and the audit row that says who did it are saved together, or not at all.',
    '  atomicAudit: true,',
    ...(loginPath ? [`  // Unauthenticated page visits are redirected here (see modules/${sessions ? 'accounts' : 'oidc'}).`, `  loginPath: '${loginPath}',`] : []),
    ...(sessions ? ['  // Asked on every request: a role that is taken away is gone at the next one, and not when the session ends.', '  session: { current: currentMembership },'] : []),
    ...(keys ? ['  // `fellow apikey:create` makes the keys, each of one tenant. A key enters only the routes that name a permission it has.', '  bearer: [apiKeyBearer({ permissionsOnly: true })],'] : []),
    ...(limits
      ? [
          '  // In each route, 120 requests a minute with the same key, or from the same address without one. After that, 429.',
          '  // With more than one process, `FELLOW_CACHE=postgres` makes them count together.',
          '  middleware: [rateLimit({ limit: 120, window: 60 })],',
        ]
      : []),
    ...(tenancy ? ['  // Suspended tenants (`fellow tenant:suspend`) are refused. Add requireRegistered: true in production.', '  tenancy: { verifyStatus: true },'] : []),
    ...(activation ? ['  // Non-core modules serve only tenants where they are active: `fellow module:activate <id> --tenant <t>`.', '  moduleActivation: true,'] : []),
    ...(dashboard ? ['  // Queues, workflows, errors and slow queries, live at /__fellow/ops, for who has the role `accounts.operator`.', '  opsDashboard: true,'] : []),
    ...fields,
    '})',
    '',
  ].join('\n')
}

const LOCKED = `  // \`fellow build\` refuses code that gives more access than a person approved with \`fellow approve\`.\n  approvals: ['auth.change'],\n`
const STATUS = '  // Suspended tenants (`fellow tenant:suspend`) are refused. Add requireRegistered: true in production.\n  tenancy: { verifyStatus: true },\n'
const APP_COMMENT = '// Application-level configuration: global middleware, shared page props, notification channels.\n'
/** What `fellow new` wrote, now and before: `make:auth` replaces an `app.ts` that nobody has changed. */
const UNTOUCHED = [
  appFile(),
  appFile({ tenancy: false }),
  appFile({ keys: true, limits: true }),
  appFile({ tenancy: false, limits: true }),
  // The templates for React and for an API up to 1.0.0-beta.10. Then, up to 1.0.0-beta.9 and up to 1.0.0-beta.5, the others and these.
  ...[`${APP_COMMENT}export default defineApp({\n${LOCKED}})\n`, `${APP_COMMENT}export default defineApp({\n${LOCKED}${STATUS}})\n`, `export default defineApp({\n${LOCKED}})\n`, `${APP_COMMENT}export default defineApp({\n${STATUS}})\n`, 'export default defineApp({})\n'].map((body) => `import { defineApp } from '@fellowframework/core'\n\n${body}`),
]

const APP_TYPES = `// The types of the browser say what is there: a date arrives as text, and a form has the fields of its route.
declare module '@fellowframework/core' {
  interface AppTypes {
    datesAsText: true
    strictForms: true
  }
}

`

/** app.ts as a new application has it. */
export const withAppTypes = (app: string) => (app.includes('interface AppTypes') ? app : app.replace(/^(?:import .+\n)+\n/, (first) => first + APP_TYPES))

export function authFiles(context: { root: string; frontend?: PageFrontend; locale?: UiLocale; headless?: boolean }, notes: Diagnostic[]): PlannedFile[] {
  const headless = context.headless ?? isHeadless(context.root)
  const frontend = context.frontend ?? detectFrontend(context.root)
  const copy = UI_COPY[context.locale ?? detectLocale(context.root)]
  const m = 'modules/accounts'
  const files: PlannedFile[] = [
    {
      path: `${m}/module.ts`,
      content: `import { defineModule } from '@fellowframework/core'

export default defineModule({
  id: 'accounts',
  version: '0.1.0',
  core: true,
  name: 'Accounts',
  description: 'Users, tenant memberships and session authentication.',
  fellow: '__RANGE__',
  dependencies: {},
  permissions: {},
  roles: {
    // For who runs the installation, and not for who manages a customer: the dashboard shows all of them.
    'accounts.operator': { description: 'Runs the installation: opens the operations dashboard.', permissions: ['fellow.ops.view'] },
  },
})
`,
    },
    {
      path: `${m}/public.ts`,
      content: `// Public API of the "accounts" module.
export { addMembership, createUser, currentMembership, findUserByEmail, removeMembership } from './services/accounts'
export type { User } from './services/accounts'
`,
    },
    {
      path: migrationPath(context as never, 'accounts', 'create_accounts'),
      content: `-- A person can belong to several tenants, so users and memberships are global by design.
-- fellow:global accounts_users
-- fellow:global accounts_memberships
create table accounts_users (
  id uuid primary key default gen_random_uuid(),
  email text not null unique check (email = lower(email)),
  name text not null,
  password_hash text not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table accounts_memberships (
  user_id uuid not null references accounts_users (id) on delete cascade,
  tenant_id uuid not null,
  roles text[] not null default '{}',
  created_at timestamptz not null default now(),
  primary key (user_id, tenant_id)
);
`,
    },
    {
      path: `${m}/services/accounts.ts`,
      content: `import { FellowError, audit, errors, hashPassword, sql, verifyPassword, type SavedSession, type SessionAccess } from '@fellowframework/core'

export interface User {
  id: string
  email: string
  name: string
}

interface Membership {
  tenant_id: string
  roles: string[]
}

// Verified against when the e-mail is unknown, so response time does not reveal which accounts exist.
const DUMMY_HASH = await hashPassword(crypto.randomUUID())

export async function createUser(input: { email: string; name: string; password: string }): Promise<User> {
  const [user] = await sql<User>\`
    insert into accounts_users (email, name, password_hash)
    values (\${input.email.toLowerCase()}, \${input.name}, \${await hashPassword(input.password)})
    returning id, email, name\`
  return user!
}

export async function findUserByEmail(email: string): Promise<User | null> {
  const [user] = await sql<User>\`select id, email, name from accounts_users where email = \${email.toLowerCase()}\`
  return user ?? null
}

export async function addMembership(userId: string, tenantId: string, roles: string[]): Promise<void> {
  await sql\`
    insert into accounts_memberships (user_id, tenant_id, roles) values (\${userId}, \${tenantId}, \${roles})
    on conflict (user_id, tenant_id) do update set roles = excluded.roles\`
}

/** Takes a person out of an organization: the sessions they have there end at their next request. */
export async function removeMembership(userId: string, tenantId: string): Promise<void> {
  await sql\`delete from accounts_memberships where user_id = \${userId} and tenant_id = \${tenantId}\`
}

/** What the person may do now (\\\`session.current\\\` in app.ts, on every request). \\\`null\\\` ends the session. */
export async function currentMembership(session: SavedSession): Promise<SessionAccess | null> {
  // The provider of \\\`fellow make:auth --oidc\\\` says the roles of this one.
  if (session.method === 'oidc') return session
  const [membership] = await sql<Membership>\`
    select tenant_id, roles from accounts_memberships where user_id = \${session.subject} and tenant_id = \${session.tenantId}\`
  return membership ?? null
}

/**
 * Verifies credentials and picks the tenant to sign in to. With several memberships the caller
 * must choose one (\\\`accounts.tenant_selection_required\\\` lists them).
 */
export async function authenticate(email: string, password: string, tenantId?: string): Promise<{ user: User; membership: Membership }> {
  const [row] = await sql<User & { password_hash: string }>\`
    select id, email, name, password_hash from accounts_users where email = \${email.toLowerCase()}\`
  const valid = await verifyPassword(password, row?.password_hash ?? DUMMY_HASH)
  if (!row) throw new FellowError('accounts.invalid_credentials', 'Invalid e-mail or password.', { status: 401 })

  const memberships = await sql<Membership>\`
    select tenant_id, roles from accounts_memberships where user_id = \${row.id} order by created_at\`
  if (!valid) {
    // Failed attempts on a known account are audited in every organization it belongs to.
    for (const entry of memberships) await audit('accounts.login', { tenantId: entry.tenant_id, actor: row.id, outcome: 'failure', resource: { type: 'accounts.user', id: row.id } })
    throw new FellowError('accounts.invalid_credentials', 'Invalid e-mail or password.', { status: 401 })
  }
  const membership = tenantId ? memberships.find((entry) => entry.tenant_id === tenantId) : memberships.length === 1 ? memberships[0] : undefined
  if (!membership) {
    if (memberships.length > 1 && !tenantId) {
      throw new FellowError('accounts.tenant_selection_required', 'Choose the organization to sign in to.', {
        status: 409,
        details: { tenants: memberships.map((entry) => entry.tenant_id) },
      })
    }
    throw errors.forbidden()
  }
  await audit('accounts.login', { tenantId: membership.tenant_id, actor: row.id, resource: { type: 'accounts.user', id: row.id } })
  return { user: { id: row.id, email: row.email, name: row.name }, membership }
}
`,
    },
    {
      path: `${m}/routes/session.create.ts`,
      content: `import { defineRoute, rateLimit, startSession, z } from '@fellowframework/core'
import { authenticate } from '../services/accounts'

export default defineRoute({
  id: 'accounts.session.create',
  method: 'POST',
  path: '/api/accounts/session',
  summary: 'Sign in with e-mail and password',
  input: {
    body: z.object({ email: z.email(), password: z.string().min(1).max(200), tenant_id: z.uuid().optional() }),
  },
  output: z.object({
    user: z.object({ id: z.uuid(), email: z.string(), name: z.string() }),
    tenant_id: z.uuid(),
    csrf_token: z.string(),
  }),
  access: 'public',
  tenant: 'none',
  // Five attempts at each account, and sixty from one address: an office signs in, and a list of accounts does not go far.
  middleware: [rateLimit({ limit: 60, window: 60, by: 'ip' }), rateLimit({ limit: 5, window: 60, by: ['ip', 'body.email'] })],
  errors: ['accounts.invalid_credentials', 'accounts.tenant_selection_required'],
  handler: async ({ input }) => {
    const { user, membership } = await authenticate(input.body.email, input.body.password, input.body.tenant_id)
    const { csrf } = await startSession({ subject: user.id, tenantId: membership.tenant_id, roles: membership.roles, name: user.name, method: 'password' })
    return { user, tenant_id: membership.tenant_id, csrf_token: csrf }
  },
})
`,
    },
    {
      path: `${m}/routes/session.delete.ts`,
      content: `import { defineRoute, endSession, z } from '@fellowframework/core'

export default defineRoute({
  id: 'accounts.session.delete',
  method: 'DELETE',
  path: '/api/accounts/session',
  summary: 'Sign out',
  output: z.null(),
  status: 204,
  access: 'authenticated',
  tenant: 'none',
  handler: async () => {
    await endSession()
    return null
  },
})
`,
    },
    {
      path: `${m}/routes/me.ts`,
      content: `import { defineRoute, z } from '@fellowframework/core'

export default defineRoute({
  id: 'accounts.me.show',
  method: 'GET',
  path: '/api/accounts/me',
  summary: 'Current identity',
  output: z.object({
    subject: z.string(),
    name: z.string().nullable(),
    tenant_id: z.string().nullable(),
    roles: z.array(z.string()),
    permissions: z.array(z.string()),
  }),
  access: 'authenticated',
  tenant: 'none',
  handler: ({ identity }) => ({
    subject: identity!.subject,
    name: identity!.name ?? null,
    tenant_id: identity!.tenantId,
    roles: identity!.roles ?? [],
    permissions: identity!.permissions,
  }),
})
`,
    },
    {
      path: `${m}/routes/login.page.ts`,
      content: `import { definePage, z } from '@fellowframework/core'

// Only same-site relative paths are accepted, so the login page cannot be used as an open redirect.
const safeRedirect = z
  .string()
  .regex(/^\\/(?![/\\\\])/)
  .optional()
  .catch(undefined)

export default definePage({
  id: 'accounts.login.show',
  path: '/login',
  component: 'accounts/Login',
  summary: 'Sign-in page',
  input: { query: z.object({ redirect: safeRedirect }) },
  props: z.object({ redirect: z.string() }),
  access: 'public',
  tenant: 'none',
  handler: ({ input }) => ({ redirect: input.query.redirect ?? '/' }),
})
`,
    },
    frontend === 'react'
      ? {
          path: `${m}/pages/Login.tsx`,
          content: `import { Head, router, useForm } from '@fellowframework/react'
import { api } from '~/src/fellow.gen'

export default function Login({ redirect }: { redirect: string }) {
  const form = useForm(
    api,
    'accounts.session.create',
    { email: '', password: '' },
    { onSuccess: () => router.visit(redirect) },
  )

  return (
    <>
      <Head title="${copy.signIn}" />
      <main className="page narrow">
        <h1>${copy.signIn}</h1>
        <form
          className="card"
          onSubmit={(e) => {
            e.preventDefault()
            void form.submit()
          }}
        >
          <label>
            <span>${copy.email}</span>
            <input
              type="email"
              autoComplete="username"
              required
              value={form.data.email}
              onChange={(e) => form.setData('email', e.target.value)}
            />
            {form.errors.email && <small className="error">{form.errors.email}</small>}
          </label>
          <label>
            <span>${copy.password}</span>
            <input
              type="password"
              autoComplete="current-password"
              required
              value={form.data.password}
              onChange={(e) => form.setData('password', e.target.value)}
            />
          </label>
          {form.errors._ && <p className="error">{form.errors._}</p>}
          <button type="submit" disabled={form.processing}>${copy.signIn}</button>
        </form>
      </main>
    </>
  )
}
`,
        }
      : {
          path: `${m}/pages/Login.vue`,
          content: `<script setup lang="ts">
import { Head, router, useForm } from '@fellowframework/vue'
import { api } from '~/src/fellow.gen'

const props = defineProps<{ redirect: string }>()

const form = useForm(
  api,
  'accounts.session.create',
  { email: '', password: '' },
  { onSuccess: () => router.visit(props.redirect) },
)
</script>

<template>
  <Head title="${copy.signIn}" />
  <main class="page narrow">
    <h1>${copy.signIn}</h1>
    <form class="card" @submit.prevent="form.submit()">
      <label>
        <span>${copy.email}</span>
        <input v-model="form.data.email" type="email" autocomplete="username" required />
        <small v-if="form.errors.email" class="error">{{ form.errors.email }}</small>
      </label>
      <label>
        <span>${copy.password}</span>
        <input v-model="form.data.password" type="password" autocomplete="current-password" required />
      </label>
      <p v-if="form.errors._" class="error">{{ form.errors._ }}</p>
      <button type="submit" :disabled="form.processing.value">${copy.signIn}</button>
    </form>
  </main>
</template>
`,
        },
    {
      path: `${m}/seed.ts`,
      content: `// Creates a person who signs in, and their place in a tenant:
//   bun modules/accounts/seed.ts <email> <tenant slug or id> [role,role]
// It makes the password and shows it once. To choose it, set SEED_PASSWORD: on the command line, others would read it.
import { closeDb, findTenant } from '@fellowframework/core'
import { addMembership, createUser, findUserByEmail } from './services/accounts'

const [email, wanted, given = ''] = process.argv.slice(2)
if (!email?.includes('@') || !wanted) {
  console.error('Usage: bun modules/accounts/seed.ts <email> <tenant slug or id> [role,role]')
  process.exit(2)
}
const tenant = await findTenant(wanted)
if (!tenant) {
  console.error(\`There is no tenant "\${wanted}". Create it: bun fellow tenant:create <slug> --name "<name>"\`)
  process.exit(1)
}
const roles = given.split(',').filter(Boolean)
const known = await findUserByEmail(email)
const password = process.env.SEED_PASSWORD || crypto.randomUUID()
const user = known ?? (await createUser({ email, name: email.split('@')[0]!, password }))
await addMembership(user.id, tenant.id, roles)
console.log(\`\${email} signs in to "\${tenant.slug}"\${roles.length > 0 ? \` as \${roles.join(', ')}\` : ''}\${known ? ', with the password they had' : ''}.\`)
// To who ran this, in the terminal, and not to a log.
if (!known && !process.env.SEED_PASSWORD) process.stdout.write(\`Password: \${password}\\n\`)
await closeDb()
`,
    },
    {
      path: `${m}/tests/accounts.test.ts`,
      content: `import { afterAll, beforeAll, describe, expect, setSystemTime, test } from 'bun:test'
import { listAudit, runAsTenant } from '@fellowframework/core'
import { createTestApp, type TestApp } from '@fellowframework/core/testing'
import { addMembership, createUser, removeMembership } from '../services/accounts'

let app: TestApp
const tenantA = crypto.randomUUID()
const tenantB = crypto.randomUUID()
const email = \`ana-\${crypto.randomUUID()}@example.test\`
const password = 'correct horse battery staple'

beforeAll(async () => {
  app = await createTestApp({ migrate: true })
  const user = await createUser({ email, name: 'Ana', password })
  await addMembership(user.id, tenantA, [])
})
afterAll(() => app.close())

describe('accounts.session.create', () => {
  test('signs in, sets an HttpOnly session cookie and exposes the identity', async () => {
    const agent = app.agent()
    const login = await agent.request('POST', '/api/accounts/session', { body: { email, password } })
    expect(login.status).toBe(200)
    expect(login.body.tenant_id).toBe(tenantA)
    expect(login.headers.get('set-cookie')).toContain('HttpOnly')

    const me = await agent.request('GET', '/api/accounts/me')
    expect(me.status).toBe(200)
    expect(me.body.tenant_id).toBe(tenantA)

    const [entry] = await runAsTenant(tenantA, () => listAudit({ action: 'accounts.login', limit: 1 }))
    expect(entry).toMatchObject({ outcome: 'success', actor: login.body.user.id })
  })

  test('rejects wrong credentials without revealing which part is wrong', async () => {
    const wrong = await app.call('accounts.session.create', { body: { email, password: 'nope' }, ip: '192.0.2.1' })
    const unknown = await app.call('accounts.session.create', { body: { email: 'ghost@example.test', password }, ip: '192.0.2.1' })
    expect(wrong.status).toBe(401)
    expect(unknown.body.error.code).toBe(wrong.body.error.code)
  })

  test('asks to choose a tenant when the user belongs to several', async () => {
    const other = \`multi-\${crypto.randomUUID()}@example.test\`
    const user = await createUser({ email: other, name: 'Multi', password })
    await addMembership(user.id, tenantA, [])
    await addMembership(user.id, tenantB, [])
    const ambiguous = await app.call('accounts.session.create', { body: { email: other, password }, ip: '192.0.2.2' })
    expect(ambiguous.status).toBe(409)
    expect(ambiguous.body.error.details.tenants.sort()).toEqual([tenantA, tenantB].sort())
    const chosen = await app.call('accounts.session.create', { body: { email: other, password, tenant_id: tenantB }, ip: '192.0.2.2' })
    expect(chosen.body.tenant_id).toBe(tenantB)
  })

  test('throttles repeated attempts at an account, and not the other people of the same address', async () => {
    const colleague = \`bia-\${crypto.randomUUID()}@example.test\`
    await addMembership((await createUser({ email: colleague, name: 'Bia', password })).id, tenantA, [])
    setSystemTime(new Date('2030-01-01T00:00:01Z')) // one fixed-window minute for the whole test
    try {
      const attempt = async (address: string, secret: string) => (await app.call('accounts.session.create', { body: { email: address, password: secret }, ip: '192.0.2.99' })).status
      const statuses: number[] = []
      for (let time = 0; time < 6; time++) statuses.push(await attempt(email, 'nope'))
      expect(statuses).toEqual([401, 401, 401, 401, 401, 429])
      expect(await attempt(colleague, password)).toBe(200)
    } finally {
      setSystemTime()
    }
  })

  test('a role is gone at the next request, and so is the session of who leaves the organization', async () => {
    const user = await createUser({ email: \`leaves-\${crypto.randomUUID()}@example.test\`, name: 'Leaves', password })
    await addMembership(user.id, tenantA, ['accounts.guest'])
    const agent = app.agent()
    await agent.request('POST', '/api/accounts/session', { body: { email: user.email, password } })
    const roles = async () => (await agent.request('GET', '/api/accounts/me')).body.roles
    expect(await roles()).toEqual(['accounts.guest'])
    await addMembership(user.id, tenantA, [])
    expect(await roles()).toEqual([])
    await removeMembership(user.id, tenantA)
    expect((await agent.request('GET', '/api/accounts/me')).status).toBe(401)
  })
})

test('accounts.me.show requires authentication', async () => {
  expect((await app.call('accounts.me.show')).status).toBe(401)
})

describe('accounts.session.delete', () => {
  test('requires the CSRF token for session-authenticated requests, then ends the session', async () => {
    const agent = app.agent()
    const login = await agent.request('POST', '/api/accounts/session', { body: { email, password } })

    const forged = await agent.request('DELETE', '/api/accounts/session')
    expect(forged.status).toBe(403)
    expect(forged.body.error.code).toBe('auth.csrf_mismatch')

    const logout = await agent.request('DELETE', '/api/accounts/session', { headers: { 'x-csrf-token': login.body.csrf_token } })
    expect(logout.status).toBe(204)
    expect((await agent.request('GET', '/api/accounts/me')).status).toBe(401)
  })
})

test('accounts.login.show never redirects outside the site', async () => {
  for (const redirect of ['//evil.example', 'https://evil.example', '/\\\\evil.example']) {
    const page = await app.call('accounts.login.show', { query: { redirect }, headers: { 'x-inertia': 'true' } })
    expect(page.body.props.redirect).toBe('/')
  }
  const ok = await app.call('accounts.login.show', { query: { redirect: '/records' }, headers: { 'x-inertia': 'true' } })
  expect(ok.body.props.redirect).toBe('/records')
})
`,
    },
  ]
  const appPath = join(context.root, 'app.ts')
  const app = existsSync(appPath) ? readFileSync(appPath, 'utf8') : null
  if (app === null || UNTOUCHED.includes(app.replace(APP_TYPES, ''))) {
    const [keys, limits] = ['apiKeyBearer(', 'rateLimit('].map((call) => !!app?.includes(call))
    const signedIn = appFile({ sessions: true, keys, limits, ...(!headless && { loginPath: '/login' }) })
    files.push({ path: 'app.ts', content: app?.includes(APP_TYPES) ? withAppTypes(signedIn) : signedIn, intent: 'update' })
  } else if (!app.includes(headless ? 'currentMembership' : 'loginPath')) {
    notes.push({ id: 'FW-GEN-002', severity: 'warning', rule: 'app-login-path', file: 'app.ts', message: `app.ts was customized, so ${headless ? 'session.current was' : 'loginPath and session.current were'} not added.`, suggestion: `Add ${headless ? '' : "`loginPath: '/login'` and "}\`session: { current: currentMembership }\` (from './modules/accounts/public') to defineApp({...}) in app.ts.` })
  }
  if (!headless) return files
  // Without pages: no login page, and no test of it.
  return files
    .filter(({ path }) => !/\/pages\/Login\.\w+$|\/routes\/login\.page\.ts$/.test(path))
    .map((file) => (file.path.endsWith('/tests/accounts.test.ts') ? { ...file, content: file.content.replace(/\ntest\('accounts\.login\.show[\s\S]*$/, '\n') } : file))
}

/**
 * Generates the `modules/oidc` module wired to `OIDC_ISSUER`, `OIDC_CLIENT_ID`, optional `OIDC_CLIENT_SECRET`
 * (PKCE public clients need no secret), and `OIDC_REDIRECT_URI`.
 */
export function oidcAuthFiles(): PlannedFile[] {
  const m = 'modules/oidc'
  return [
    {
      path: `${m}/module.ts`,
      content: `import { defineModule } from '@fellowframework/core'

export default defineModule({
  id: 'oidc',
  version: '0.1.0',
  core: true,
  name: 'OIDC',
  description: 'OpenID Connect (authorization code + PKCE) sign-in and session management.',
  fellow: '__RANGE__',
  dependencies: {},
  permissions: {},
})
`,
    },
    {
      path: `${m}/public.ts`,
      content: `// Public API of the "oidc" module.
export { getOidcClient, mapOidcClaims } from './services/oidc'
`,
    },
    {
      path: `${m}/config.ts`,
      content: `import { defineConfig, z } from '@fellowframework/core'

/** OpenID Connect settings. Leave OIDC_CLIENT_SECRET empty for public PKCE clients. */
export default defineConfig({
  module: 'oidc',
  schema: z.object({
    OIDC_ISSUER: z.url().describe('OpenID Connect issuer URL.'),
    OIDC_CLIENT_ID: z.string().min(1).describe('OIDC client id.'),
    OIDC_CLIENT_SECRET: z.string().min(1).optional().describe('Optional client secret (omit for public PKCE clients).'),
    OIDC_REDIRECT_URI: z.url().default('http://localhost:3000/api/oidc/callback').describe('Registered OIDC callback URL.'),
  }),
})
`,
    },
    {
      path: `${m}/services/oidc.ts`,
      content: `import { createOidcClient, type OidcClaims } from '@fellowframework/core'
import config from '../config'

let cachedClient: ReturnType<typeof createOidcClient> | undefined

/** Lazily creates the OIDC client from validated module config (PKCE S256 + userinfo enrichment). */
export function getOidcClient() {
  if (!cachedClient) {
    const env = config()
    cachedClient = createOidcClient({
      issuer: env.OIDC_ISSUER,
      clientId: env.OIDC_CLIENT_ID,
      ...(env.OIDC_CLIENT_SECRET ? { clientSecret: env.OIDC_CLIENT_SECRET } : {}),
      redirectUri: env.OIDC_REDIRECT_URI,
      allowInsecureRequests: env.OIDC_ISSUER.startsWith('http://'),
    })
  }
  return cachedClient
}

export function resetOidcClient(): void {
  cachedClient = undefined
  config.reset()
}

/**
 * Maps verified OIDC claims (ID token + userinfo) into a Fellow session identity.
 *
 * Security: \`tenantId\` is intentionally left \`null\` rather than trusting a claim from the token.
 * Resolve the tenant from a database mapping table (for example \`(issuer, org_id) -> tenant_id\`) so a user
 * or organization created at the identity provider can never choose which tenant they enter.
 */
export function mapOidcClaims(claims: OidcClaims): { subject: string; tenantId: string | null; roles: string[]; name?: string } {
  const name = typeof claims.name === 'string' ? claims.name : typeof claims.email === 'string' ? claims.email : undefined
  return { subject: claims.sub, tenantId: null, roles: [], ...(name ? { name } : {}) }
}
`,
    },
    {
      path: `${m}/routes/login.get.ts`,
      content: `import { defineRoute, redirect, z } from '@fellowframework/core'
import { getOidcClient } from '../services/oidc'

export default defineRoute({
  id: 'oidc.login.start',
  method: 'GET',
  path: '/api/oidc/login',
  summary: 'Start OpenID Connect PKCE login',
  output: z.null(),
  status: 302,
  access: 'public',
  tenant: 'none',
  handler: async () => {
    const url = await getOidcClient().authorizationUrl()
    return redirect(url.href)
  },
})
`,
    },
    {
      path: `${m}/routes/callback.get.ts`,
      content: `import { defineRoute, redirect, startSession, z } from '@fellowframework/core'
import { getOidcClient, mapOidcClaims } from '../services/oidc'

export default defineRoute({
  id: 'oidc.callback.complete',
  method: 'GET',
  path: '/api/oidc/callback',
  summary: 'Complete OpenID Connect callback and start a session',
  output: z.null(),
  status: 302,
  access: 'public',
  tenant: 'none',
  handler: async ({ request }) => {
    const claims = await getOidcClient().callback(request.url)
    await startSession({ ...mapOidcClaims(claims), method: 'oidc' })
    return redirect('/')
  },
})
`,
    },
    {
      path: `${m}/routes/session.delete.ts`,
      content: `import { defineRoute, endSession, z } from '@fellowframework/core'

export default defineRoute({
  id: 'oidc.session.delete',
  method: 'DELETE',
  path: '/api/oidc/session',
  summary: 'Sign out',
  output: z.null(),
  status: 204,
  access: 'authenticated',
  tenant: 'none',
  handler: async () => {
    await endSession()
    return null
  },
})
`,
    },
    {
      path: `${m}/routes/me.get.ts`,
      content: `import { defineRoute, z } from '@fellowframework/core'

export default defineRoute({
  id: 'oidc.me.show',
  method: 'GET',
  path: '/api/oidc/me',
  summary: 'Current identity',
  output: z.object({
    subject: z.string(),
    name: z.string().nullable(),
    tenant_id: z.string().nullable(),
    roles: z.array(z.string()),
    permissions: z.array(z.string()),
  }),
  access: 'authenticated',
  tenant: 'none',
  handler: ({ identity }) => ({
    subject: identity!.subject,
    name: identity!.name ?? null,
    tenant_id: identity!.tenantId,
    roles: identity!.roles ?? [],
    permissions: identity!.permissions,
  }),
})
`,
    },
    {
      path: `${m}/tests/oidc.test.ts`,
      content: `import { afterAll, beforeAll, expect, test } from 'bun:test'
import { createTestApp, testIdentity, type TestApp } from '@fellowframework/core/testing'
import { mapOidcClaims, resetOidcClient } from '../services/oidc'

let app: TestApp
const savedEnv = {
  OIDC_ISSUER: process.env.OIDC_ISSUER,
  OIDC_CLIENT_ID: process.env.OIDC_CLIENT_ID,
  OIDC_CLIENT_SECRET: process.env.OIDC_CLIENT_SECRET,
}

beforeAll(async () => {
  process.env.OIDC_ISSUER = 'http://127.0.0.1:1'
  process.env.OIDC_CLIENT_ID = 'test-client'
  process.env.OIDC_CLIENT_SECRET = ''
  resetOidcClient()
  app = await createTestApp()
})
afterAll(async () => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  resetOidcClient()
  await app.close()
})

test('oidc.me.show requires authentication and returns the verified identity', async () => {
  expect((await app.call('oidc.me.show')).status).toBe(401)
  const me = await app.call('oidc.me.show', { identity: testIdentity({ subject: 'oidc-user-1', name: 'Ada' }) })
  expect(me.status).toBe(200)
  expect(me.body.subject).toBe('oidc-user-1')
})

test('oidc.callback.complete rejects unknown state', async () => {
  const res = await app.call('oidc.callback.complete', { query: { state: 'unknown', code: 'x' } })
  expect(res.status).toBe(400)
})

test('oidc.login.start and oidc.session.delete are wired', async () => {
  expect((await app.call('oidc.session.delete')).status).toBe(401)
  expect(app.project.modules.some((mod) => mod.routes.some((r) => r.contract.id === 'oidc.login.start'))).toBe(true)
  expect(mapOidcClaims({ sub: 'u1', tenant_id: 'untrusted-tenant', email: 'ada@example.test', name: 'Ada' })).toEqual({
    subject: 'u1',
    tenantId: null,
    roles: [],
    name: 'Ada',
  })
})
`,
    },
  ]
}

// ── Commands ───────────────────────────────────────────────────────────────

export const appGeneratorCommands: Command[] = [
  {
    name: 'make:page',
    summary: 'Create a page: contract (Inertia protocol), page component (.vue or .tsx) and test.',
    usage: 'fellow make:page <module>/<Path> [--path /custom/:param] [--component <module>/<Component>]',
    options: [
      { name: 'path', type: 'string', description: 'Custom URL path (e.g. /p/:code). Default: inferred from <module>/<Path>.' },
      { name: 'component', type: 'string', description: 'Reuse an existing page component (<module>/<Name>) without overwriting or duplicating it.' },
      ...GENERATOR_OPTIONS,
    ],
    mutates: true,
    async run(context) {
      const target = requireArg(context, 0, 'module/Path')
      if (!target.includes('/')) {
        // Other generators name things with dots (make:route records.documents.list); a page is a component path.
        const [module, ...rest] = target.split('.')
        const suggestion = module && rest.length > 0 ? ` Did you mean \`fellow make:page ${module}/${rest.map((part) => pascal(part)).join('/')}\`?` : ''
        throw new UsageError(`make:page takes the page component path <module>/<Path>, with slashes and a PascalCase file name (e.g. records/documents/Show), not "${target}".${suggestion}`)
      }
      requireModule(context, target.split('/')[0]!)
      const customPath = context.flags.path ? String(context.flags.path) : undefined
      const customComponent = context.flags.component ? String(context.flags.component) : undefined
      if (customComponent) {
        if (!customComponent.includes('/')) {
          throw new UsageError(`--component must be <module>/<Path> (e.g. ${target.split('/')[0]}/Show), got "${customComponent}".`)
        }
        requireModule(context, customComponent.split('/')[0]!)
      }
      return executePlan(
        context,
        pageFiles(target, detectFrontend(context.root), { path: customPath, component: customComponent, root: context.root }),
      )
    },
  },
  {
    name: 'make:policy',
    summary: 'Create a resource policy (per-record authorization) and its test.',
    usage: 'fellow make:policy <module>.<entity> [--abilities view,update,delete]',
    options: [{ name: 'abilities', type: 'string', description: 'Comma-separated abilities. Default: view,update,delete.' }, ...GENERATOR_OPTIONS],
    mutates: true,
    async run(context) {
      const n = resourceNames(requireArg(context, 0, 'module.entity'), { root: context.root })
      requireModule(context, n.module)
      const abilities = String(context.flags.abilities ?? 'view,update,delete').split(',').map((a) => assertIdentifier(a.trim(), 'Ability'))
      const hasEntity = existsSync(join(context.root, `modules/${n.module}/entities/${n.entity}.ts`))
      const type = hasEntity ? n.Entity : `{ id: string }`
      const notes: Diagnostic[] = []
      const manifest = addPermissions(context, n.module, Object.fromEntries(abilities.map((a) => [`${n.module}.${n.entity}.${a}`, `${pascal(a)} ${words(n.entities)}`])), notes)
      return executePlan(
        context,
        [
          ...(manifest ? [manifest] : []),
          {
            path: `modules/${n.module}/policies/${n.entity}.ts`,
            content: `import { definePolicy, hasPermission } from '@fellowframework/core'
${hasEntity ? `import type { ${n.Entity} } from '../entities/${n.entity}'\n` : ''}
/**
 * Per-record rules for ${n.module}.${n.entity}. Each ability starts as a permission check;
 * add record conditions (ownership, status) where the business requires them.
 */
export default definePolicy<${type}, ${abilities.map((a) => `'${a}'`).join(' | ')}>({
  name: '${n.module}.${n.entity}',
  abilities: {
${abilities.map((a) => `    ${a}: (identity) => hasPermission(identity, '${n.module}.${n.entity}.${a}'),`).join('\n')}
  },
})
`,
          },
          {
            path: `modules/${n.module}/tests/${n.entity}.policy.test.ts`,
            content: `import { expect, test } from 'bun:test'
import { testIdentity } from '@fellowframework/core/testing'
import policy from '../policies/${n.entity}'

const resource = { id: crypto.randomUUID() } as never

test('${n.module}.${n.entity} policy allows each ability only with its permission', async () => {
${abilities.map((a) => `  expect(await policy.can('${a}', resource, testIdentity({ permissions: ['${n.module}.${n.entity}.${a}'] }))).toBe(true)\n  expect(await policy.can('${a}', resource, testIdentity())).toBe(false)`).join('\n')}
})
`,
          },
        ],
        notes,
      )
    },
  },
  {
    name: 'make:middleware',
    summary: 'Create a typed middleware.',
    usage: 'fellow make:middleware <module>.<name>',
    options: GENERATOR_OPTIONS,
    mutates: true,
    async run(context) {
      const [module, name] = splitName(requireArg(context, 0, 'module.name'), 2, '<module>.<name>')
      requireModule(context, module!)
      return executePlan(context, [
        {
          path: `modules/${module}/middleware/${name}.ts`,
          content: `import { defineMiddleware } from '@fellowframework/core'

/** Runs after authentication, before input validation. Add it to a route: \`middleware: [${camel(name!)}]\`. */
export const ${camel(name!)} = defineMiddleware('${module}.${name}', async (context, next) => {
  // Inspect context.request / context.identity, throw a FellowError to stop, or change the response.
  return next()
})

export default ${camel(name!)}
`,
        },
      ])
    },
  },
  {
    name: 'make:notification',
    summary: 'Create a notification with mail and in-app (database) channels.',
    usage: 'fellow make:notification <module>.<entity>.<event>',
    options: GENERATOR_OPTIONS,
    mutates: true,
    async run(context) {
      const [module, entity, event] = splitName(requireArg(context, 0, 'module.entity.event'), 3, '<module>.<entity>.<event>')
      requireModule(context, module!)
      const name = `${module}.${entity}.${event}`
      const variable = camel(`${entity}_${event}`)
      return executePlan(context, [
        {
          path: `modules/${module}/notifications/${entity}.${event}.ts`,
          content: `import { defineNotification, z } from '@fellowframework/core'

export const ${variable} = defineNotification({
  name: '${name}',
  payload: z.object({ id: z.uuid(), title: z.string() }),
  channels: {
    mail: (payload, recipient) => ({
      subject: \`${pascal(entity!)} ${words(event!)}: \${payload.title}\`,
      text: \`Hello \${recipient.name ?? ''},\\n\\n${pascal(entity!)} "\${payload.title}" was ${words(event!)}.\`,
    }),
    database: (payload) => ({ title: \`${pascal(entity!)} ${words(event!)}\`, body: payload.title, data: { id: payload.id } }),
  },
})

export default ${variable}
`,
        },
        {
          path: `modules/${module}/tests/${entity}.${event}.notification.test.ts`,
          content: `import { afterAll, beforeAll, expect, test } from 'bun:test'
import { notify, runAsTenant } from '@fellowframework/core'
import { createTestApp, type TestApp } from '@fellowframework/core/testing'
import notification from '../notifications/${entity}.${event}'

let app: TestApp
beforeAll(async () => {
  app = await createTestApp()
})
afterAll(() => app.close())

test('${name} is delivered through every channel', async () => {
  const results = await runAsTenant(crypto.randomUUID(), () =>
    notify({ subject: 'u1', email: 'u1@example.test' }, notification, { id: crypto.randomUUID(), title: 'Sample' }),
  )
  expect(results.every((result) => result.ok)).toBe(true)
  expect(app.notifications.map((delivery) => delivery.channel).sort()).toEqual(['database', 'mail'])
})
`,
        },
      ])
    },
  },
  {
    name: 'make:service',
    summary: 'Create an application service and its test.',
    usage: 'fellow make:service <module>.<name>',
    options: GENERATOR_OPTIONS,
    mutates: true,
    async run(context) {
      const [module, name] = splitName(requireArg(context, 0, 'module.name'), 2, '<module>.<name>')
      requireModule(context, module!)
      const fn = camel(name!)
      return executePlan(context, [
        {
          path: `modules/${module}/services/${name}.ts`,
          content: `import { useTenant } from '@fellowframework/core'

/** ${pascal(name!)}: business rule of module "${module}". Routes and pages call services; services own the data access. */
export async function ${fn}(input: { id: string }): Promise<{ id: string; tenantId: string }> {
  return { id: input.id, tenantId: useTenant() }
}
`,
        },
        {
          path: `modules/${module}/tests/${name}.service.test.ts`,
          content: `import { expect, test } from 'bun:test'
import { runAsTenant } from '@fellowframework/core'
import { ${fn} } from '../services/${name}'

test('${fn} runs inside the caller tenant', async () => {
  const tenant = crypto.randomUUID()
  expect(await runAsTenant(tenant, () => ${fn}({ id: 'x' }))).toEqual({ id: 'x', tenantId: tenant })
})
`,
        },
      ])
    },
  },
  {
    name: 'make:test',
    summary: 'Create a test file wired to the test app.',
    usage: 'fellow make:test <module>.<name>',
    options: GENERATOR_OPTIONS,
    mutates: true,
    async run(context) {
      const [module, name] = splitName(requireArg(context, 0, 'module.name'), 2, '<module>.<name>')
      requireModule(context, module!)
      return executePlan(context, [
        {
          path: `modules/${module}/tests/${name}.test.ts`,
          content: `import { afterAll, beforeAll, expect, test } from 'bun:test'
import { createTestApp, testIdentity, type TestApp } from '@fellowframework/core/testing'

let app: TestApp
beforeAll(async () => {
  app = await createTestApp({ migrate: true })
})
afterAll(() => app.close())

test('${module}.${name}', async () => {
  const identity = testIdentity({ permissions: [] })
  expect(identity.tenantId).toBeString()
  // const response = await app.call('<route id>', { identity, body: {} })
})
`,
        },
      ])
    },
  },
  {
    name: 'make:config',
    summary: "Create a module's validated configuration (environment variables).",
    usage: 'fellow make:config <module>',
    options: GENERATOR_OPTIONS,
    mutates: true,
    async run(context) {
      const module = assertIdentifier(requireArg(context, 0, 'module'), 'Module')
      requireModule(context, module)
      const prefix = `${module.toUpperCase()}_`
      return executePlan(context, [
        {
          path: `modules/${module}/config.ts`,
          content: `import { defineConfig, z } from '@fellowframework/core'

/** Configuration of module "${module}". Keys start with ${prefix}; \`fellow doctor\` validates them. */
export default defineConfig({
  module: '${module}',
  schema: z.object({
    ${prefix}PAGE_SIZE: z.coerce.number().int().min(1).max(100).default(20).describe('Default page size.'),
  }),
})
`,
        },
      ])
    },
  },
  {
    name: 'make:factory',
    summary: 'Create a deterministic test-data factory for an entity (infers fields from the entity when --fields is omitted).',
    usage: 'fellow make:factory <module>.<entity> [--fields title:string,done:bool]',
    options: [fieldsOption, ...GENERATOR_OPTIONS],
    mutates: true,
    async run(context) {
      const n = resourceNames(requireArg(context, 0, 'module.entity'), { root: context.root })
      requireModule(context, n.module)
      const entityPath = join(context.root, `modules/${n.module}/entities/${n.entity}.ts`)
      if (!existsSync(entityPath)) {
        throw new UsageError(`Entity ${n.module}.${n.entity} does not exist. Run \`fellow make:entity\` first.`)
      }
      const fields = context.flags.fields ? parseFields(String(context.flags.fields)) : inferFieldsFromEntity(entityPath)
      return executePlan(context, [factoryFile(n, fields)])
    },
  },
  {
    name: 'make:auth',
    summary: 'Create authentication: the accounts module (passwords + sessions) or the oidc module (--oidc).',
    usage: 'fellow make:auth [--oidc] [--locale en|pt-BR|es]',
    options: [
      { name: 'oidc', type: 'boolean', description: 'Generate the OIDC PKCE module (modules/oidc) instead of password accounts.' },
      { name: 'locale', type: 'string', description: 'UI language for generated pages: en (default), pt-BR, or es.' },
      ...GENERATOR_OPTIONS,
    ],
    mutates: true,
    async run(context) {
      const notes: Diagnostic[] = []
      const { FELLOW_RANGE, withContracts } = await import('./generators')
      const rawFiles = context.flags.oidc
        ? oidcAuthFiles()
        : authFiles({ root: context.root, locale: detectLocale(context.root, context.flags.locale as string | undefined) }, notes)
      const files: PlannedFile[] = rawFiles.map((file) => ({ ...file, content: file.content.replace('__RANGE__', FELLOW_RANGE) }))
      if (context.flags.oidc) {
        const envExample = oidcEnvExample(context.root)
        if (envExample) files.push(envExample)
      }
      return executePlan(context, withContracts(context.root, files, notes), notes)
    },
  },
]

/** `.env.example` with the OIDC variables appended (the ones it does not name yet), or null when it has them all. */
function oidcEnvExample(root: string): PlannedFile | null {
  const file = join(root, '.env.example')
  const current = existsSync(file) ? readFileSync(file, 'utf8') : ''
  const missing = OIDC_ENV.filter((variable) => !new RegExp(`^\\s*${variable.name}=`, 'm').test(current))
  if (missing.length === 0) return null
  const block = missing.map((variable) => `# ${variable.description}\n${variable.name}=${variable.example}`).join('\n\n')
  const separator = current === '' ? '' : current.endsWith('\n\n') ? '' : current.endsWith('\n') ? '\n' : '\n\n'
  return { path: '.env.example', content: `${current}${separator}${block}\n`, intent: 'update' }
}

export { FIELD_TYPES }
