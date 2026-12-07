import { expect, test } from 'bun:test'
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { buildApp, buildClient, compileSfc, hasClientEntry, isWatchedAppPath, readTemplate, renderShell } from '../src'
import { bundleDependencies, createModuleServer, DEV_PREFIX, depId, startDev } from '../src/dev'
import { appNitroConfig } from '../src/nitro'
import { prerenderRoutes } from '@fellowframework/core/nitro'

const SFC = `<script setup lang="ts">
import { ref } from 'vue'
const count = ref<number>(1)
</script>
<template><button @click="count++">n {{ count }}</button></template>
<style scoped>button { color: red }</style>`

test('compileSfc: browser, server and HMR outputs from the official compiler', () => {
  const browser = compileSfc('/app/A.vue', SFC, { production: true })
  expect(browser.code).toContain('export default __sfc__')
  expect(browser.code).not.toContain('ref<number>') // TypeScript stripped
  expect(browser.css).toMatch(/button\[data-v-[0-9a-f]{8}\]/)
  expect(browser.code).not.toContain('__file') // no absolute paths in production
  expect(compileSfc('/app/A.vue', SFC, { ssr: true }).code).toContain('ssrRender')
  const hot = compileSfc('/app/A.vue', SFC, { hmr: true })
  expect(hot.code).toContain('__sfc__.render = render')
  expect(hot.code).toContain(`__fellowHot.vue(__sfc__, "${hot.id}", "${hot.scriptHash}")`)
  // A template-only edit keeps the script hash (re-render with state); a script edit changes it (reload).
  expect(compileSfc('/app/A.vue', SFC.replace('n {{', 'clicks {{'), { hmr: true }).scriptHash).toBe(hot.scriptHash)
  expect(compileSfc('/app/A.vue', SFC.replace('ref<number>(1)', 'ref<number>(2)'), { hmr: true }).scriptHash).not.toBe(hot.scriptHash)
})

test('compileSfc: template-only and script-only components', () => {
  expect(compileSfc('/app/T.vue', '<template><p>hi</p></template>').code).toContain('__sfc__.render = render')
  expect(compileSfc('/app/T.vue', '<template><p>hi</p></template>', { ssr: true }).code).toContain('__sfc__.ssrRender = render')
})

test('index.html is the template; the entry script is replaced by the given tags', () => {
  const root = join(import.meta.dir, `.tmp-shell-${process.pid}`)
  mkdirSync(root, { recursive: true })
  try {
    writeFileSync(join(root, 'index.html'), '<html><head><title>x</title></head><body><div id="app"></div><script type="module" src="/src/main.ts"></script></body></html>')
    const { html, entry } = readTemplate(root)
    expect(entry).toBe(join(root, 'src/main.ts'))
    const shell = renderShell(html, { styles: ['/_fellow/a.css'], scripts: ['/_fellow/main.js'] })
    expect(shell).toContain('<link rel="stylesheet" href="/_fellow/a.css"></head>')
    expect(shell).toContain('<script type="module" src="/_fellow/main.js"></script>')
    expect(shell).not.toContain('/src/main.ts')
    writeFileSync(join(root, 'index.html'), '<html><body></body></html>')
    expect(() => readTemplate(root)).toThrow(/must load the client entry/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('dependencies are pre-bundled once with shared chunks (one Vue instance for every importer)', async () => {
  expect(depId('@inertiajs/vue3')).toBe('@inertiajs__vue3')
  const root = join(import.meta.dir, '..')
  const outputs = await bundleDependencies(root, ['vue', 'vue/server-renderer', 'not-installed-pkg'])
  expect([...outputs.keys()]).toEqual(expect.arrayContaining(['vue.js', 'vue__server-renderer.js']))
  // vue/server-renderer imports vue: with splitting, Vue lives in a shared chunk both entries import.
  const chunks = [...outputs.keys()].filter((name) => name.startsWith('chunk-'))
  expect(chunks.length).toBeGreaterThan(0)
  expect(outputs.get('vue.js')).toContain('chunk-')
  expect(outputs.get('vue__server-renderer.js')).toContain('chunk-')
  // A missing package fails in the browser with a clear message instead of breaking every dependency.
  expect(outputs.get('not-installed-pkg.js')).toContain('cannot resolve dependency "not-installed-pkg"')
  // Development build: Vue's HMR runtime is present.
  expect([...outputs.values()].join('\n')).toContain('__VUE_HMR_RUNTIME__')
})

test('a static build prerenders the public pages that have no tenant and no path parameters', async () => {
  const routes = await prerenderRoutes(join(import.meta.dir, '../../../examples/records'))
  expect(routes).toContain('/')
  expect(routes.every((route) => !/[:*]/.test(route) && !route.startsWith('/api/'))).toBe(true)
  const config = await appNitroConfig(join(import.meta.dir, '../../../examples/records'), { dev: false, preset: 'static' })
  expect((config as { prerender?: { routes: string[]; crawlLinks: boolean } }).prerender).toMatchObject({ routes, crawlLinks: true, autoSubfolderIndex: false })
  expect('prerender' in (await appNitroConfig(join(import.meta.dir, '../../../examples/records'), { dev: false }))).toBe(false)
})

test('buildApp succeeds for headless API-only projects with no index.html or Vue', async () => {
  const root = join(import.meta.dir, `.tmp-api-only-${process.pid}`)
  mkdirSync(join(root, 'modules/health/routes'), { recursive: true })
  try {
    writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'api-only-test', private: true, type: 'module' }))
    writeFileSync(join(root, 'app.ts'), `import { defineApp } from '@fellowframework/core'\nexport default defineApp({})\n`)
    writeFileSync(
      join(root, 'modules/health/module.ts'),
      `import { defineModule } from '@fellowframework/core'\nexport default defineModule({ id: 'health', name: 'Health', version: '0.1.0', fellow: '>=1.0.0-alpha.0' })\n`,
    )
    writeFileSync(
      join(root, 'modules/health/routes/ping.get.ts'),
      `import { defineRoute, z } from '@fellowframework/core'\nexport default defineRoute({\n  id: 'health.ping',\n  method: 'GET',\n  path: '/api/ping',\n  access: 'public',\n  tenant: 'none',\n  output: z.object({ ok: z.boolean() }),\n  handler: async () => ({ ok: true }),\n})\n`,
    )

    expect(hasClientEntry(root)).toBe(false)
    const built = await buildApp(root, { logLevel: 0 })
    expect(built.client).toBeNull()
    expect(built.clientMs).toBe(0)
    expect(existsSync(join(root, '.output/server/index.mjs'))).toBe(true)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('createModuleServer auto-imports react/jsx-dev-runtime when transforming .tsx files', async () => {
  const root = join(import.meta.dir, `.tmp-tsx-dev-${process.pid}`)
  mkdirSync(join(root, 'src'), { recursive: true })
  try {
    writeFileSync(join(root, 'index.html'), '<html><body><div id="app"></div><script type="module" src="/src/main.tsx"></script></body></html>')
    writeFileSync(join(root, 'src/main.tsx'), 'export function App() { return <><h1>hi</h1></> }\n')
    const server = createModuleServer(root, { hmr: false, log: () => {} })
    try {
      await server.prepare()
      const res = await fetch(`http://127.0.0.1:${server.port}${DEV_PREFIX}/@fs/src/main.tsx`)
      expect(res.status).toBe(200)
      const code = await res.text()
      expect(code).toContain(`${DEV_PREFIX}/@deps/react__jsx-dev-runtime.js`)
      expect(code).toContain('jsxDEV')
    } finally {
      server.stop()
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('bundleDependencies wraps CSS-only npm packages as browser style injectors instead of CJS crash', async () => {
  const root = join(import.meta.dir, `.tmp-css-dep-${process.pid}`)
  const pkgDir = join(root, 'node_modules/fake-css-kit')
  mkdirSync(join(pkgDir, 'dist'), { recursive: true })
  try {
    writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'css-dep-test', type: 'module' }))
    writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name: 'fake-css-kit', main: './dist/index.css' }))
    writeFileSync(join(pkgDir, 'dist/tokens.css'), ':root { --brand: #101827; }\n')
    writeFileSync(join(pkgDir, 'dist/index.css'), '@import "./tokens.css";\n.room-bar { color: var(--brand); }\n')

    const outputs = await bundleDependencies(root, ['fake-css-kit'])
    const code = outputs.get('fake-css-kit.js') ?? ''
    expect(code).not.toContain('cannot resolve dependency')
    expect(code).toContain('data-fellow-css')
    expect(code).toContain('--brand')
    expect(code).toContain('.room-bar')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('buildClient omits production source maps by default and emits them only when requested', async () => {
  const root = join(import.meta.dir, `.tmp-sourcemap-${process.pid}`)
  mkdirSync(join(root, 'src'), { recursive: true })
  try {
    writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'sm-test', type: 'module' }))
    writeFileSync(join(root, 'index.html'), '<html><head></head><body><div id="app"></div><script type="module" src="/src/main.ts"></script></body></html>')
    writeFileSync(join(root, 'src/main.ts'), 'export const answer = 42\nconsole.log(answer)\n')

    await buildClient(root, { production: true })
    const defaultFiles = readdirSync(join(root, 'public/_fellow'))
    expect(defaultFiles.some((file) => file.endsWith('.map'))).toBe(false)

    await buildClient(root, { production: true, sourcemap: 'linked' })
    const optInFiles = readdirSync(join(root, 'public/_fellow'))
    expect(optInFiles.some((file) => file.endsWith('.map'))).toBe(true)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('buildClient keeps root-relative stylesheet URLs (files in public/) and reports failures with file and reason', async () => {
  const root = join(import.meta.dir, `.tmp-public-url-${process.pid}`)
  mkdirSync(join(root, 'src'), { recursive: true })
  mkdirSync(join(root, 'public/fonts'), { recursive: true })
  try {
    writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'public-url-test', type: 'module' }))
    writeFileSync(join(root, 'index.html'), '<html><head></head><body><div id="app"></div><script type="module" src="/src/main.ts"></script></body></html>')
    writeFileSync(join(root, 'src/main.ts'), "import './app.css'\nconsole.log(1)\n")
    writeFileSync(join(root, 'public/fonts/brand.woff2'), 'font')
    writeFileSync(join(root, 'src/app.css'), '@import "/theme.css";\n@font-face { font-family: brand; src: url("/fonts/brand.woff2") }\nbody { background: url(/img/bg.png) }\n')
    const { manifest } = await buildClient(root, { production: true })
    const css = await Bun.file(join(root, 'public', manifest.css[0]!)).text()
    expect(css).toContain('/fonts/brand.woff2')
    expect(css).toContain('/img/bg.png')
    expect(css).toContain('/theme.css')

    // A file that does not exist: the error names the file, the position and the reason (not just "Bundle failed").
    writeFileSync(join(root, 'src/main.ts'), "import './app.css'\nimport { missing } from './nowhere'\nconsole.log(missing)\n")
    const error = await buildClient(root, { production: true }).then(() => null, (cause: Error) => cause.message)
    expect(error).toContain('src/main.ts:2:')
    expect(error).toContain('./nowhere')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('isWatchedAppPath watches app files and ignores docs, qa, tests and generated outputs', () => {
  expect(isWatchedAppPath('app.ts')).toBe(true)
  expect(isWatchedAppPath('index.html')).toBe(true)
  expect(isWatchedAppPath('package.json')).toBe(true)
  expect(isWatchedAppPath('fellow.json')).toBe(true)
  expect(isWatchedAppPath('src/main.tsx')).toBe(true)
  expect(isWatchedAppPath('modules/chat/routes/send.post.ts')).toBe(true)
  expect(isWatchedAppPath('server/middleware/log.ts')).toBe(true)

  expect(isWatchedAppPath('qa/smoke.ts')).toBe(false)
  expect(isWatchedAppPath('docs/guide.md')).toBe(false)
  expect(isWatchedAppPath('README.md')).toBe(false)
  expect(isWatchedAppPath('modules/chat/tests/chat.test.ts')).toBe(false)
  expect(isWatchedAppPath('src/fellow.gen.ts')).toBe(false)
  expect(isWatchedAppPath('.output/server/index.mjs')).toBe(false)
})

test('built Nitro server returns 404 on unknown paths and missing /_fellow/* assets instead of 200 HTML shell', async () => {
  const root = join(import.meta.dir, `.tmp-404-${process.pid}`)
  mkdirSync(join(root, 'src'), { recursive: true })
  mkdirSync(join(root, 'modules/home/routes'), { recursive: true })
  let proc: ReturnType<typeof Bun.spawn> | undefined
  try {
    writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'notfound-test', private: true, type: 'module' }))
    writeFileSync(join(root, 'index.html'), '<html><head></head><body><div id="app"></div><script type="module" src="/src/main.ts"></script></body></html>')
    writeFileSync(join(root, 'src/main.ts'), 'export const booted = true\n')
    writeFileSync(join(root, 'app.ts'), `import { defineApp } from '@fellowframework/core'\nexport default defineApp({})\n`)
    writeFileSync(
      join(root, 'modules/home/module.ts'),
      `import { defineModule } from '@fellowframework/core'\nexport default defineModule({ id: 'home', name: 'Home', version: '0.1.0', fellow: '>=1.0.0-alpha.0' })\n`,
    )
    writeFileSync(
      join(root, 'modules/home/routes/welcome.page.ts'),
      `import { definePage, z } from '@fellowframework/core'\nexport default definePage({ id: 'home.welcome', path: '/', component: 'home/Welcome', props: z.object({ ok: z.boolean() }), access: 'public', tenant: 'none', handler: () => ({ ok: true }) })\n`,
    )
    const config = await appNitroConfig(root, { dev: false })
    expect(config.renderer).toBe(false)

    await buildApp(root, { logLevel: 0 })
    const port = 44100 + (process.pid % 1000)
    proc = Bun.spawn(['bun', '.output/server/index.mjs'], {
      cwd: root,
      env: { ...process.env, PORT: String(port), HOST: '127.0.0.1' },
      stdout: 'pipe',
      stderr: 'pipe',
    })
    let ready = false
    for (let i = 0; i < 40; i++) {
      try {
        if ((await fetch(`http://127.0.0.1:${port}/__fellow/health`)).status === 200) {
          ready = true
          break
        }
      } catch {}
      await Bun.sleep(100)
    }
    expect(ready).toBe(true)

    expect((await fetch(`http://127.0.0.1:${port}/`)).status).toBe(200)
    expect((await fetch(`http://127.0.0.1:${port}/does-not-exist`)).status).toBe(404)
    expect((await fetch(`http://127.0.0.1:${port}/_fellow/missing-chunk.js`)).status).toBe(404)
    expect((await fetch(`http://127.0.0.1:${port}/api/does-not-exist`)).status).toBe(404)

    // A browser visit gets the page shell with the error page, still 404; API, assets and non-HTML clients stay JSON.
    const html = { accept: 'text/html,application/xhtml+xml,*/*;q=0.8' }
    const page = await fetch(`http://127.0.0.1:${port}/does-not-exist?x=<b>`, { headers: html })
    expect(page.status).toBe(404)
    expect(page.headers.get('content-type')).toContain('text/html')
    const body = await page.text()
    expect(body).toContain('<div id="app">')
    expect(body).toContain('"component":"fellow/Error"')
    expect(body).toContain('"status":404')
    expect(body).not.toContain('<b>')
    for (const path of ['/api/does-not-exist', '/_fellow/missing-chunk.js', '/__fellow/missing']) {
      const response = await fetch(`http://127.0.0.1:${port}${path}`, { headers: html })
      expect({ path, status: response.status, type: response.headers.get('content-type') }).toMatchObject({ path, status: 404, type: expect.stringContaining('json') })
    }
    expect(page.headers.get('vary')).toContain('Accept')
    const inertia = await fetch(`http://127.0.0.1:${port}/does-not-exist`, { headers: { ...html, 'x-inertia': 'true' } })
    expect({ status: inertia.status, location: inertia.headers.get('x-inertia-location') }).toEqual({ status: 409, location: `http://127.0.0.1:${port}/does-not-exist` })
    const json = await fetch(`http://127.0.0.1:${port}/does-not-exist`, { headers: { accept: 'application/json' } })
    expect(json.headers.get('content-type')).toContain('json')
    const head = await fetch(`http://127.0.0.1:${port}/does-not-exist`, { method: 'HEAD', headers: html })
    expect(head.status).toBe(404)
    expect(await fetch(`http://127.0.0.1:${port}/does-not-exist`, { method: 'POST', headers: html }).then((r) => r.headers.get('content-type'))).toContain('json')
  } finally {
    try { proc?.kill('SIGTERM') } catch {}
    if (proc) await proc.exited
    rmSync(root, { recursive: true, force: true })
  }
}, 45_000)

test('fellow dev regenerates the page index when a page component is added or removed, and stops with an open event stream', async () => {
  const root = join(import.meta.dir, `.tmp-dev-pages-${process.pid}`)
  mkdirSync(join(root, 'src'), { recursive: true })
  mkdirSync(join(root, 'modules/home/routes'), { recursive: true })
  mkdirSync(join(root, 'modules/home/pages'), { recursive: true })
  let dev: Awaited<ReturnType<typeof startDev>> | undefined
  try {
    writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'dev-pages-test', private: true, type: 'module' }))
    writeFileSync(join(root, 'index.html'), '<html><head></head><body><div id="app"></div><script type="module" src="/src/main.ts"></script></body></html>')
    writeFileSync(join(root, 'src/main.ts'), 'export const booted = true\n')
    writeFileSync(join(root, 'modules/home/module.ts'), `import { defineModule } from '@fellowframework/core'\nexport default defineModule({ id: 'home', name: 'Home', version: '0.1.0', fellow: '>=1.0.0-alpha.0' })\n`)
    writeFileSync(
      join(root, 'modules/home/routes/welcome.page.ts'),
      `import { definePage, z } from '@fellowframework/core'\nexport default definePage({ id: 'home.welcome', path: '/', component: 'home/Welcome', props: z.object({ ok: z.boolean() }), access: 'public', tenant: 'none', handler: () => ({ ok: true }) })\n`,
    )
    writeFileSync(join(root, 'modules/home/pages/Welcome.vue'), '<template><main>hi</main></template>\n')
    let pages = 0
    let routes = 0
    const port = 45100 + (process.pid % 1000)
    dev = await startDev(root, { port, hostname: '127.0.0.1', log: () => {}, onPagesChanged: () => { pages++ }, onRoutesChanged: () => { routes++ } })
    const waitFor = async (check: () => boolean) => {
      for (let i = 0; i < 100 && !check(); i++) await Bun.sleep(50)
      return check()
    }
    writeFileSync(join(root, 'modules/home/pages/NotFound.vue'), '<template><main>lost</main></template>\n')
    expect(await waitFor(() => pages === 1)).toBe(true)
    // Editing an existing page is a normal hot update, not an index change.
    writeFileSync(join(root, 'modules/home/pages/NotFound.vue'), '<template><main>still lost</main></template>\n')
    await Bun.sleep(300)
    expect(pages).toBe(1)
    rmSync(join(root, 'modules/home/pages/NotFound.vue'))
    expect(await waitFor(() => pages === 2)).toBe(true)
    expect(routes).toBe(0)


    // An open browser tab keeps the HMR event stream alive. Without traffic the Nitro dev server would drop it after
    // 10 s (and the client would reload); with it, a restart or a close that waits for it would hang.
    const openStream = async () => {
      const stream = { received: '', closed: false, socket: undefined as unknown as Awaited<ReturnType<typeof Bun.connect>> }
      stream.socket = await Bun.connect({ hostname: '127.0.0.1', port, socket: { data: (_socket, chunk) => { stream.received += chunk.toString() }, close: () => { stream.closed = true } } })
      stream.socket.write(`GET /_fellow/dev/@events HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nAccept: text/event-stream\r\n\r\n`)
      expect(await waitFor(() => stream.received.includes('retry:'))).toBe(true)
      return stream
    }
    const tab = await openStream()
    // The heartbeat keeps it busy.
    for (let i = 0; i < 120 && !tab.received.includes(': ping'); i++) await Bun.sleep(50)
    expect(tab.received).toContain(': ping')
    // A new route file restarts the server without waiting for the open stream, which is dropped (the tab reconnects
    // and reloads), and the new server answers.
    writeFileSync(
      join(root, 'modules/home/routes/ping.get.ts'),
      `import { defineRoute, z } from '@fellowframework/core'\nexport default defineRoute({ id: 'home.ping.get', method: 'GET', path: '/api/home/ping', access: 'public', tenant: 'none', output: z.object({ ok: z.boolean() }), handler: () => ({ ok: true }) })\n`,
    )
    let ping = 0
    for (let i = 0; i < 100 && ping !== 200; i++) {
      ping = await fetch(`http://127.0.0.1:${port}/api/home/ping`).then((response) => response.status, () => 0)
      if (ping !== 200) await Bun.sleep(100)
    }
    expect({ routes, ping, dropped: await waitFor(() => tab.closed) }).toEqual({ routes: 1, ping: 200, dropped: true })
    // The boot module imports every channel (and listener, job, workflow, schedule): adding or deleting one restarts
    // the server too, or a deleted channel stays imported and every request answers 500 until `fellow dev` restarts.
    const answers = async (path: string) => {
      let status = 0
      for (let i = 0; i < 100 && status !== 200; i++) {
        status = await fetch(`http://127.0.0.1:${port}${path}`).then((response) => response.status, () => 0)
        if (status !== 200) await Bun.sleep(100)
      }
      return status
    }
    mkdirSync(join(root, 'modules/home/channels'), { recursive: true })
    writeFileSync(join(root, 'modules/home/channels/news.ts'), `import { defineChannel } from '@fellowframework/core'\nexport default defineChannel({ name: 'home.news', access: 'public', authorize: () => true })\n`)
    expect(await waitFor(() => routes === 2)).toBe(true)
    expect(await answers('/api/home/ping')).toBe(200)
    rmSync(join(root, 'modules/home/channels/news.ts'))
    expect(await waitFor(() => routes === 3)).toBe(true)
    expect(await answers('/api/home/ping')).toBe(200)
    // Saved empty first (the restart fails: no contract yet), then filled in: the next save restarts it and the new
    // content is read, not the empty module imported before.
    writeFileSync(join(root, 'modules/home/channels/later.ts'), '')
    expect(await waitFor(() => routes === 4)).toBe(true)
    await Bun.sleep(300)
    writeFileSync(join(root, 'modules/home/channels/later.ts'), `import { defineChannel } from '@fellowframework/core'\nexport default defineChannel({ name: 'home.later', access: 'public', authorize: () => true })\n`)
    expect(await answers('/api/home/ping')).toBe(200)
    expect(routes).toBe(5)
    // Closing (Ctrl+C, SIGTERM) does not wait for an open stream either.
    const second = await openStream()
    const closing = dev.close().then(() => true)
    dev = undefined
    const closed = await Promise.race([closing, Bun.sleep(5000).then(() => false)])
    second.socket.end()
    expect(closed).toBe(true)
  } finally {
    await dev?.close()
    rmSync(root, { recursive: true, force: true })
  }
}, 30_000)
