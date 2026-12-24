import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { SQL } from 'bun'
import {
  applyRetention,
  closeDb,
  defineMiddleware,
  defineModule,
  definePage,
  defineRoute,
  errors,
  executePage,
  executeRoute,
  getPool,
  recordInstalled,
  redirect,
  registerApp,
  resetApp,
  runAsTenant,
  setModuleStatus,
  setPageRenderer,
  setPageShell,
  sql,
  transaction,
  z,
} from '../src'
import { buildOpenApi, loadProject, validateProject } from '../src/project'
import { createTestApp } from '../src/testing'

const hasDb = Boolean(process.env.DATABASE_URL)
const CORE_ENTRY = join(import.meta.dir, '../src/index.ts')

describe('non-JSON routes, HTML 404, page redirect/SSR/head dedup, middleware params, trailingSlash and TestApp precedence', () => {
  afterEach(() => {
    resetApp()
    setPageRenderer(null)
    setPageShell(async () => '<!doctype html><html><head><meta charset="utf-8"><title>Default</title></head><body><div id="app"></div></body></html>')
  })

  test('defineRoute({ contentType }) writes raw text/XML without JSON quoting and OpenAPI emits the declared media type', async () => {
    const sitemap = defineRoute({
      id: 'home.sitemap.get',
      method: 'GET',
      path: '/sitemap.xml',
      access: 'public',
      tenant: 'none',
      contentType: 'application/xml; charset=utf-8',
      output: z.string(),
      handler: () => '<?xml version="1.0" encoding="UTF-8"?><urlset></urlset>',
    })

    const res = await executeRoute(sitemap.contract, new Request('http://fellow.test/sitemap.xml'))
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('application/xml; charset=utf-8')
    expect(await res.text()).toBe('<?xml version="1.0" encoding="UTF-8"?><urlset></urlset>')

    const scratch = join(import.meta.dir, `.tmp-content-type-${process.pid}`)
    try {
      mkdirSync(join(scratch, 'modules/home/routes'), { recursive: true })
      writeFileSync(join(scratch, 'package.json'), '{"name":"ct-test","type":"module"}')
      writeFileSync(join(scratch, 'modules/home/module.ts'), `import { defineModule } from '${CORE_ENTRY}'\nexport default defineModule({ id: 'home', version: '1.0.0', name: 'Home', description: 'Home.', fellow: '^1.0.0-alpha.0' })\n`)
      writeFileSync(
        join(scratch, 'modules/home/routes/sitemap.get.ts'),
        `import { defineRoute, z } from '${CORE_ENTRY}'\nexport default defineRoute({ id: 'home.sitemap.get', method: 'GET', path: '/sitemap.xml', access: 'public', tenant: 'none', contentType: 'application/xml; charset=utf-8', output: z.string(), handler: () => '<urlset/>' })\n`,
      )
      const project = await loadProject(scratch)
      const doc = buildOpenApi(project, { title: 'CT', version: '1.0.0' }) as any
      expect(doc.paths['/sitemap.xml'].get.responses['200'].content['application/xml']).toEqual({ schema: { type: 'string' } })
      expect(doc.paths['/sitemap.xml'].get.responses['200'].content['application/json']).toBeUndefined()
    } finally {
      rmSync(scratch, { recursive: true, force: true })
    }
  })

  test('non-API catch-all defineRoute renders HTML 404 for browser Accept: text/html and stays JSON for API/JSON callers', async () => {
    const catchAll = defineRoute({
      id: 'home.catchall.get',
      method: 'GET',
      path: '/**',
      access: 'public',
      tenant: 'none',
      output: z.null(),
      handler: () => {
        throw errors.notFound('Page not found.')
      },
    })
    const apiRoute = defineRoute({
      id: 'home.api.get',
      method: 'GET',
      path: '/api/missing',
      access: 'public',
      tenant: 'none',
      output: z.null(),
      handler: () => {
        throw errors.notFound('Resource not found.')
      },
    })

    const htmlRes = await executeRoute(catchAll.contract, new Request('http://fellow.test/does-not-exist', { headers: { accept: 'text/html' } }))
    expect(htmlRes.status).toBe(404)
    expect(htmlRes.headers.get('content-type')).toContain('text/html')
    expect(htmlRes.headers.get('vary')).toContain('Accept')
    expect(await htmlRes.text()).toContain('fellow/Error')

    const inertiaRes = await executeRoute(catchAll.contract, new Request('http://fellow.test/does-not-exist', { headers: { accept: 'text/html', 'x-inertia': 'true' } }))
    expect(inertiaRes.status).toBe(409)
    expect(inertiaRes.headers.get('x-inertia-location')).toBe('http://fellow.test/does-not-exist')

    const jsonRes = await executeRoute(catchAll.contract, new Request('http://fellow.test/does-not-exist', { headers: { accept: 'application/json' } }))
    expect(jsonRes.status).toBe(404)
    expect(jsonRes.headers.get('content-type')).toContain('application/json')

    const apiBrowserRes = await executeRoute(apiRoute.contract, new Request('http://fellow.test/api/missing', { headers: { accept: 'text/html' } }))
    expect(apiBrowserRes.status).toBe(404)
    expect(apiBrowserRes.headers.get('content-type')).toContain('application/json')
  })

  test('definePage supports redirect() without failing props validation, per-page ssr override, and deduplicates document.head tags', async () => {
    setPageShell(
      async () =>
        '<!doctype html><html><head><meta charset="utf-8"><title>Site</title><meta name="description" content="Default desc"><link rel="canonical" href="https://fellow.test/default"></head><body><div id="app"></div></body></html>',
    )

    const redirectPage = definePage({
      id: 'home.room.short',
      path: '/r/:code',
      component: 'home/Room',
      input: { params: z.object({ code: z.string() }) },
      props: z.object({ title: z.string() }),
      access: 'public',
      tenant: 'none',
      handler({ input }) {
        if (input.params.code === 'wrong') return redirect('/p/abc', 301)
        if (input.params.code === 'ext') return redirect('https://other.example/x', 302)
        return { title: input.params.code }
      },
      document: ({ props }) => ({
        title: `Room ${props.title}`,
        head: '<meta name="description" content="Custom room desc"><link rel="canonical" href="https://fellow.test/r/ok">',
      }),
    })

    const r1 = await executePage(redirectPage.contract, new Request('http://fellow.test/r/wrong'), { params: { code: 'wrong' } })
    expect(r1.status).toBe(301)
    expect(r1.headers.get('location')).toBe('/p/abc')

    const rInertiaExt = await executePage(
      redirectPage.contract,
      new Request('http://fellow.test/r/ext', { headers: { 'x-inertia': 'true' } }),
      { params: { code: 'ext' } },
    )
    expect(rInertiaExt.status).toBe(409)
    expect(rInertiaExt.headers.get('x-inertia-location')).toBe('https://other.example/x')

    const htmlRes = await executePage(redirectPage.contract, new Request('http://fellow.test/r/ok'), { params: { code: 'ok' } })
    expect(htmlRes.status).toBe(200)
    const html = await htmlRes.text()
    expect(html).toContain('<title>Room ok</title>')
    expect(html.match(/name="description"/g)).toHaveLength(1)
    expect(html).toContain('content="Custom room desc"')
    expect(html).not.toContain('Default desc')
    expect(html.match(/rel="canonical"/g)).toHaveLength(1)
    expect(html).toContain('https://fellow.test/r/ok')

    // Per-page SSR override (ssr: false disables global SSR; ssr: true enables SSR even when global ssr: false).
    let ssrCalls = 0
    setPageRenderer(async () => {
      ssrCalls++
      return { body: '<div id="app" data-server-rendered="true">SSR</div>' }
    })
    registerApp({ ssr: true })
    const noSsrPage = definePage({
      id: 'home.client.only',
      path: '/client',
      component: 'home/Client',
      props: z.object({ ok: z.boolean() }),
      access: 'public',
      tenant: 'none',
      ssr: false,
      handler: () => ({ ok: true }),
    })
    await executePage(noSsrPage.contract, new Request('http://fellow.test/client'))
    expect(ssrCalls).toBe(0)

    registerApp({ ssr: false })
    const optInSsrPage = definePage({
      id: 'home.ssr.optin',
      path: '/ssr',
      component: 'home/Ssr',
      props: z.object({ ok: z.boolean() }),
      access: 'public',
      tenant: 'none',
      ssr: true,
      handler: () => ({ ok: true }),
    })
    const ssrRes = await executePage(optInSsrPage.contract, new Request('http://fellow.test/ssr'))
    expect(ssrCalls).toBe(1)
    expect(await ssrRes.text()).toContain('data-server-rendered="true"')
  })

  test('middleware receives raw params in after-auth and Zod-validated params/input in phase: after-input', async () => {
    const seen: { phase: string; params: Record<string, unknown>; input?: unknown }[] = []
    const afterAuthMw = defineMiddleware('raw-params', async (ctx, next) => {
      seen.push({ phase: 'after-auth', params: { ...ctx.params } })
      return next()
    })
    const afterInputMw = defineMiddleware(
      'validated-params',
      async (ctx, next) => {
        seen.push({ phase: 'after-input', params: { ...ctx.params }, input: ctx.input })
        return next()
      },
      { phase: 'after-input' },
    )

    const route = defineRoute({
      id: 'home.item.show',
      method: 'GET',
      path: '/items/:num',
      input: { params: z.object({ num: z.coerce.number().int().positive() }) },
      output: z.object({ num: z.number() }),
      access: 'public',
      tenant: 'none',
      middleware: [afterAuthMw, afterInputMw],
      handler: ({ input }) => ({ num: input.params.num }),
    })

    const ok = await executeRoute(route.contract, new Request('http://fellow.test/items/42'), { params: { num: '42' } })
    expect(ok.status).toBe(200)
    expect(seen).toEqual([
      { phase: 'after-auth', params: { num: '42' } },
      { phase: 'after-input', params: { num: 42 }, input: { params: { num: 42 }, query: undefined, body: undefined } },
    ])

    // Invalid params fail validation before after-input runs.
    seen.length = 0
    const bad = await executeRoute(route.contract, new Request('http://fellow.test/items/abc'), { params: { num: 'abc' } })
    expect(bad.status).toBe(422)
    expect(seen.map((s) => s.phase)).toEqual(['after-auth'])
  })

  test('trailingSlash policy redirects GET/HEAD according to strip and add without touching / or POST', async () => {
    const page = definePage({
      id: 'home.product.show',
      path: '/plenario',
      component: 'home/Plenario',
      props: z.object({ ok: z.boolean() }),
      access: 'public',
      tenant: 'none',
      handler: () => ({ ok: true }),
    })
    const rootPage = definePage({
      id: 'home.root.show',
      path: '/',
      component: 'home/Root',
      props: z.object({ ok: z.boolean() }),
      access: 'public',
      tenant: 'none',
      handler: () => ({ ok: true }),
    })
    const postRoute = defineRoute({
      id: 'home.items.create',
      method: 'POST',
      path: '/api/items',
      output: z.object({ ok: z.boolean() }),
      access: 'public',
      tenant: 'none',
      handler: () => ({ ok: true }),
    })

    registerApp({ trailingSlash: 'strip' })
    const stripped = await executePage(page.contract, new Request('http://fellow.test/plenario/?tab=1'))
    expect(stripped.status).toBe(301)
    expect(stripped.headers.get('location')).toBe('/plenario?tab=1')
    expect((await executePage(rootPage.contract, new Request('http://fellow.test/'))).status).toBe(200)
    expect((await executeRoute(postRoute.contract, new Request('http://fellow.test/api/items/', { method: 'POST' }))).status).toBe(200)

    registerApp({ trailingSlash: 'add' })
    const added = await executePage(page.contract, new Request('http://fellow.test/plenario?tab=1'))
    expect(added.status).toBe(301)
    expect(added.headers.get('location')).toBe('/plenario/?tab=1')
  })

  test('TestApp.request follows rou3 route precedence (static > :param > ** catch-all) regardless of registration order', async () => {
    const scratch = join(import.meta.dir, `.tmp-precedence-${process.pid}`)
    try {
      mkdirSync(join(scratch, 'modules/web/routes'), { recursive: true })
      writeFileSync(join(scratch, 'package.json'), '{"name":"prec-test","type":"module"}')
      writeFileSync(join(scratch, 'modules/web/module.ts'), `import { defineModule } from '${CORE_ENTRY}'\nexport default defineModule({ id: 'web', version: '1.0.0', name: 'Web', description: 'Web.', fellow: '^1.0.0-alpha.0' })\n`)
      // Names intentionally sort catch-all FIRST (`a_catchall`), then param (`b_slug`), then nested param (`c_room`), then static (`z_new`).
      writeFileSync(join(scratch, 'modules/web/routes/a_catchall.ts'), `import { defineRoute, z } from '${CORE_ENTRY}'\nexport default defineRoute({ id: 'web.a.catchall', method: 'GET', path: '/**', access: 'public', tenant: 'none', output: z.object({ hit: z.string() }), handler: () => ({ hit: 'catchall' }) })\n`)
      writeFileSync(join(scratch, 'modules/web/routes/b_slug.ts'), `import { defineRoute, z } from '${CORE_ENTRY}'\nexport default defineRoute({ id: 'web.b.slug', method: 'GET', path: '/:slug', input: { params: z.object({ slug: z.string() }) }, access: 'public', tenant: 'none', output: z.object({ hit: z.string() }), handler: ({ input }) => ({ hit: 'slug:' + input.params.slug }) })\n`)
      writeFileSync(join(scratch, 'modules/web/routes/c_room.ts'), `import { defineRoute, z } from '${CORE_ENTRY}'\nexport default defineRoute({ id: 'web.c.room', method: 'GET', path: '/r/:code', input: { params: z.object({ code: z.string() }) }, access: 'public', tenant: 'none', output: z.object({ hit: z.string() }), handler: ({ input }) => ({ hit: 'room:' + input.params.code }) })\n`)
      writeFileSync(join(scratch, 'modules/web/routes/z_new.ts'), `import { defineRoute, z } from '${CORE_ENTRY}'\nexport default defineRoute({ id: 'web.z.new', method: 'GET', path: '/r/novo', access: 'public', tenant: 'none', output: z.object({ hit: z.string() }), handler: () => ({ hit: 'static-novo' }) })\n`)

      const app = await createTestApp({ root: scratch, moduleActivation: false })
      try {
        expect((await app.request('GET', '/r/novo')).body).toEqual({ hit: 'static-novo' })
        expect((await app.request('GET', '/r/abc')).body).toEqual({ hit: 'room:abc' })
        expect((await app.request('GET', '/plenario')).body).toEqual({ hit: 'slug:plenario' })
        expect((await app.request('GET', '/deep/nested/path')).body).toEqual({ hit: 'catchall' })
      } finally {
        await app.close()
      }
    } finally {
      rmSync(scratch, { recursive: true, force: true })
    }
  })

  test('validator emits FW-MIG-006 when a migration runs UPDATE/DELETE on an RLS-enforced table without app.tenant_id', async () => {
    const scratch = join(import.meta.dir, `.tmp-mig-rls-${process.pid}`)
    try {
      mkdirSync(join(scratch, 'modules/rooms/migrations'), { recursive: true })
      writeFileSync(join(scratch, 'package.json'), '{"name":"mig-rls","type":"module"}')
      writeFileSync(join(scratch, 'modules/rooms/module.ts'), `import { defineModule } from '${CORE_ENTRY}'\nexport default defineModule({ id: 'rooms', version: '1.0.0', name: 'Rooms', description: 'Rooms.', fellow: '^1.0.0-alpha.0' })\n`)
      writeFileSync(
        join(scratch, 'modules/rooms/migrations/0001_create_rooms.sql'),
        `create table rooms_items (id uuid primary key, tenant_id uuid not null, kind text);
alter table rooms_items enable row level security;
alter table rooms_items force row level security;
-- fellow:global rooms_settings
create table rooms_settings (key text primary key, val text);
`,
      )
      writeFileSync(join(scratch, 'modules/rooms/migrations/0002_bad_backfill.sql'), `update rooms_items set kind = 'meeting' where kind is null;\nupdate rooms_settings set val = 'x';\n`)
      writeFileSync(
        join(scratch, 'modules/rooms/migrations/0003_safe_backfill.sql'),
        `do $$ begin perform set_config('app.tenant_id', '00000000-0000-0000-0000-000000000001', true); update rooms_items set kind = 'meeting'; end $$;\n`,
      )
      const project = await loadProject(scratch)
      const migWarnings = validateProject(project).filter((d) => d.id === 'FW-MIG-006')
      expect(migWarnings).toHaveLength(1)
      expect(migWarnings[0]).toMatchObject({
        id: 'FW-MIG-006',
        severity: 'warning',
        file: 'modules/rooms/migrations/0002_bad_backfill.sql',
        data: { table: 'rooms_items', action: 'update' },
      })
    } finally {
      rmSync(scratch, { recursive: true, force: true })
    }
  })
})

describe.skipIf(!hasDb)('PostgreSQL 19: cached-plan retry (0A000), global module:disable on public routes, and test tenant cleanup', () => {
  const scratch = join(import.meta.dir, `.tmp-pg-ergo-${process.pid}`)

  beforeAll(async () => {
    mkdirSync(join(scratch, 'modules/ergo/routes'), { recursive: true })
    writeFileSync(join(scratch, 'package.json'), '{"name":"pg-ergo","type":"module"}')
    writeFileSync(
      join(scratch, 'modules/ergo/module.ts'),
      `import { defineModule } from '${CORE_ENTRY}'\nexport default defineModule({ id: 'ergo', version: '1.0.0', name: 'Ergo', description: 'Ergo.', fellow: '^1.0.0-alpha.0' })\n`,
    )
    writeFileSync(
      join(scratch, 'modules/ergo/routes/ping.get.ts'),
      `import { defineRoute, z } from '${CORE_ENTRY}'\nexport default defineRoute({ id: 'ergo.ping.get', method: 'GET', path: '/public-ping', access: 'public', tenant: 'none', output: z.object({ ok: z.boolean() }), handler: () => ({ ok: true }) })\n`,
    )
  })

  afterAll(async () => {
    resetApp()
    await getPool().unsafe('drop table if exists _fellow_test_0a000').catch(() => undefined)
    await getPool()`delete from fellow_modules where id = 'ergo'`.catch(() => undefined)
    await closeDb()
    rmSync(scratch, { recursive: true, force: true })
  })

  test('sql and transaction automatically recover from PG 0A000 cached plan must not change result type after ADD COLUMN', async () => {
    const pool = getPool()
    await pool.unsafe('drop table if exists _fellow_test_0a000')
    await pool.unsafe('create table _fellow_test_0a000 (id int primary key, name text not null)')
    const tenantId = crypto.randomUUID()

    const selectRow = (id: number) => runAsTenant(tenantId, () => sql<{ id: number; name: string; extra?: string }>`select * from _fellow_test_0a000 where id = ${id}`)
    const insertRow = (id: number) =>
      runAsTenant(tenantId, () => transaction(() => sql<{ id: number; name: string; extra?: string }>`insert into _fellow_test_0a000 (id, name) values (${id}, ${`n${id}`}) returning *`))

    for (let i = 1; i <= 3; i++) {
      await insertRow(i)
      await selectRow(i)
    }

    // Apply ADD COLUMN on an independent connection while pool connections hold cached plans.
    const ddl = new SQL({ url: process.env.DATABASE_URL!, max: 1 })
    try {
      await ddl.unsafe("alter table _fellow_test_0a000 add column extra text not null default 'v2'")
    } finally {
      await ddl.close()
    }

    const [selected] = await selectRow(1)
    expect(selected).toMatchObject({ id: 1, name: 'n1', extra: 'v2' })
    const [inserted] = await insertRow(10)
    expect(inserted).toMatchObject({ id: 10, name: 'n10', extra: 'v2' })
  })

  test('global module:disable blocks tenant: none public routes when moduleActivation is on, and app.createTenant() cleans up on close()', async () => {
    const app = await createTestApp({ root: scratch, migrate: true, moduleActivation: true })
    await recordInstalled('ergo', '1.0.0')

    const okBefore = await app.call('ergo.ping.get')
    expect(okBefore.status).toBe(200)

    await setModuleStatus('ergo', 'disabled')
    const disabledRes = await app.call('ergo.ping.get')
    expect(disabledRes.status).toBe(404)

    await setModuleStatus('ergo', 'updating')
    const updatingRes = await app.call('ergo.ping.get')
    expect(updatingRes.status).toBe(503)

    await setModuleStatus('ergo', 'installed')
    expect((await app.call('ergo.ping.get')).status).toBe(200)

    // app.createTenant() tracks tenants and applyRetention({ tenantIds }) scopes to only the requested tenant.
    const t1 = await app.createTenant({ slug: `ergo-t1-${Date.now()}` })
    const t2 = await app.createTenant({ slug: `ergo-t2-${Date.now()}` })
    const scoped = await applyRetention(
      [{ id: 'ergo', retention: [] }],
      { dryRun: true, tenantIds: [t1.id] },
    )
    expect(scoped).toEqual([])
    const scopedAudit = await applyRetention(
      [{ id: 'ergo', retention: [] }],
      { auditDays: 365, tenantIds: [t1.id] },
    )
    const auditTenants = scopedAudit.filter((r) => r.table === 'fellow_audit_log').map((r) => r.tenant)
    expect(auditTenants).toEqual([t1.slug])
    const other = crypto.randomUUID()
    for (const tenant of [t1.id, other]) {
      await getPool()`insert into fellow_workflows (id, tenant_id, name, version, status, input) values (${crypto.randomUUID()}, ${tenant}, 'ergo.waiting', 1, 'running', '{}')`
      await getPool()`insert into fellow_events (id, tenant_id, name, version, payload) values (${crypto.randomUUID()}, ${tenant}, 'ergo.thing.done', 1, '{}')`
    }

    await app.close()

    // Both tracked tenants were removed automatically by app.close(), with the work they left, and nobody else's was.
    const remaining = await getPool()`select id from fellow_tenants where id in (${t1.id}, ${t2.id})`
    expect(remaining).toHaveLength(0)
    const work = (await getPool()`
      select tenant_id from fellow_workflows where tenant_id in (${t1.id}, ${other})
      union all select tenant_id from fellow_events where tenant_id in (${t1.id}, ${other})`) as { tenant_id: string }[]
    expect(work.map((row) => row.tenant_id)).toEqual([other, other])
    await getPool()`delete from fellow_workflows where tenant_id = ${other}`
    await getPool()`delete from fellow_events where tenant_id = ${other}`
  })
})
