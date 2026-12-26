// Fellow dev server: Nitro (in-process, `nitro/builder`) renders and serves the application; the Fellow module
// server beside it serves unbundled browser modules with state-preserving HMR. Bun only: no Vite, no Node.js.
//
// - Dependencies (bare imports) are pre-bundled in ONE Bun.build with code splitting, so a package shared by two
//   dependencies (Vue under @inertiajs/vue3 and under the app) exists once. A newly discovered dependency rebuilds
//   them and reloads the page.
// - App modules are transformed one by one and served at /_fellow/dev/@fs/<path>; Nitro proxies /_fellow/dev.
// - A .vue edit re-renders in place (template only, state kept) or reloads that component (script edit); a CSS
//   edit swaps the stylesheet. Any other edit reloads the page once Nitro has rebuilt the server.
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, watch } from 'node:fs'
import { dirname, extname, join, relative, resolve, sep } from 'node:path'
import { NO_SSR, readApplication, readRoutes, type RouteState } from '@fellowframework/core/nitro'
import { build as buildNitro, createDevServer, createNitro, prepare } from 'nitro/builder'
import { vueDefines, writeFile } from './client'
import { createDevRecorder, type DevRecorder } from './dev-state'
import { appNitroConfig } from './nitro'
import { aliasPlugin, compileSass, sassPlugin, vuePlugin } from './plugins'
import { SHELL_FILE, hasClientEntry, readTemplate, renderShell } from './shell'
import { compileSfc, typeFiles } from './vue'

export const DEV_PREFIX = '/_fellow/dev'
const IGNORED = new Set(['node_modules', '.output', '.nitro', '.fellow', '.git', 'dist', 'storage', 'public'])
const WATCHED_DIRS = new Set(['modules', 'src', 'server'])
const WATCHED_ROOT_FILES = new Set(['app.ts', 'index.html', 'package.json', 'fellow.json', 'tsconfig.json', '.env', '.env.local'])
const ASSET = /\.(svg|png|jpe?g|gif|webp|avif|ico|woff2?|ttf|otf|mp4|webm|mp3|wav|txt)$/
const IDENT = /^[A-Za-z_$][\w$]*$/

/**
 * Files the dev module server may send (`@fs`, `@raw`): inside the application, and never a dotfile or a file in a
 * dot-directory (`.env`, `.git`, `.output`), in `node_modules`, in the root `storage/` or `dist/`, or a key or
 * certificate. Anything else in the project, secrets included, stays unreadable through the dev port. A module named
 * `storage` is still served: only the root directories are refused.
 */
export function isServableDevFile(root: string, file: string): boolean {
  if (!file.startsWith(root + sep)) return false
  const parts = relative(root, file).split(sep)
  if (parts.some((part) => part.startsWith('.') || part === 'node_modules')) return false
  if (parts[0] === 'storage' || parts[0] === 'dist') return false
  return !/\.(?:pem|key|crt|cer|p12|pfx)$/i.test(file)
}

/**
 * In dev a stylesheet reaches the page as a `<style>` element, where a relative `url()` resolves against the page
 * URL, not the stylesheet. Points each relative `url()` (and `~/`) at the file itself, served raw.
 */
export function rewriteCssUrls(css: string, root: string, dir: string): string {
  return css.replace(/url\(\s*(["']?)([^"')]+?)\1\s*\)/g, (match, _quote: string, url: string) => {
    if (/^(?:[a-z][a-z0-9+.-]*:|\/|#)/i.test(url)) return match
    const [, path = url, suffix = ''] = /^([^?#]*)(.*)$/.exec(url) ?? []
    const file = path.startsWith('~/') ? join(root, path.slice(2)) : resolve(dir, path)
    if (!isServableDevFile(root, file)) return match
    return `url("${DEV_PREFIX}/@raw/${encodeURI(relative(root, file).split(sep).join('/'))}${suffix}")`
  })
}

/**
 * Returns true only for paths that belong to the running application (`modules/`, `src/`, `server/`,
 * and root config/entry files). Edits outside the app (e.g. `qa/`, `docs/`, `README.md`, or test files)
 * never trigger a dev-server reload.
 */
export function isWatchedAppPath(rel: string): boolean {
  const norm = rel.split('\\').join('/').replace(/^\.\//, '')
  if (!norm || norm === 'src/fellow.gen.ts' || norm === 'src/fellow.gen.ts.tmp') return false
  const parts = norm.split('/')
  const top = parts[0]!
  if (IGNORED.has(top)) return false
  if (parts.length === 1) return WATCHED_ROOT_FILES.has(top)
  if (!WATCHED_DIRS.has(top)) return false
  if (/(?:^|\/)tests\//.test(norm) || /\.test\.[cm]?[jt]sx?$/.test(norm)) return false
  return true
}

export interface DevOptions {
  port?: number
  hostname?: string
  /** Host names, IP addresses and CIDR ranges the server answers besides this computer. */
  allow?: string[]
  /**
   * Called when what the server lists changed (regenerate src/fellow.gen.ts): a route, module manifest, listener, job,
   * workflow, schedule or channel was added or removed, or the contract of a route says another id or address.
   */
  onRoutesChanged?: (signal: AbortSignal) => Promise<void> | void
  /** Called when page components (`.vue` / `.tsx` under a module's `pages/`) are added or removed (regenerate src/fellow.gen.ts); the browser then reloads. */
  onPagesChanged?: () => Promise<void> | void
  log?: (line: string) => void
  /** false turns every change into a full reload. */
  hmr?: boolean
}

export interface DevServer {
  url: string
  close(): Promise<void>
}

/**
 * `server.idleTimeout` of app.ts, for the dev server in front of the application's worker, so a request is cut in
 * development when it would be cut in production. app.ts is not executed here: a value that is not a plain number
 * means no limit in development. Undefined (not set): Bun's default.
 */
export function devIdleTimeout(root: string): number | undefined {
  const file = join(root, 'app.ts')
  const value = existsSync(file) ? /\bidleTimeout\s*:\s*([^,}\n]+)/.exec(readFileSync(file, 'utf8'))?.[1]?.trim() : undefined
  return value === undefined ? undefined : /^\d+$/.test(value) ? Math.min(Number(value), 255) : 0
}

/**
 * Nitro answers only this computer and the devices it approved, and writes the access code of a new device (and which
 * devices it refused) at the `info` level, which Fellow leaves off to keep one line per change in the terminal. Only
 * these lines go through: without them the page that asks for the code has no answer.
 */
function showAccessNotices(logger: { info: (...args: never[]) => void }, log: (line: string) => void): void {
  const info = logger.info as (...args: unknown[]) => void
  logger.info = ((message: unknown, ...rest: unknown[]) => {
    if (typeof message !== 'string' || !/^(?:Access codes? |Blocked |Cannot approve )/.test(message)) return info(message, ...rest)
    log(message.replace(/`nitro approve/g, '`bunx --bun nitro approve'))
  }) as typeof logger.info
}

export async function startDev(root: string, options: DevOptions = {}): Promise<DevServer> {
  // Bun says where a file is, and not by which link somebody reached the project.
  root = realpathSync(resolve(root))
  const log = options.log ?? ((line: string) => console.log(`[fellow] ${line}`))
  const port = options.port ?? 3000
  const hostname = options.hostname ?? 'localhost'
  const url = `http://${hostname}:${port}/`
  const hasClient = hasClientEntry(root)
  let recorder: DevRecorder | undefined
  const modules = hasClient ? createModuleServer(root, { hmr: options.hmr !== false, log, recorder: () => recorder }) : null
  recorder = createDevRecorder(root, { url, modulePort: modules?.port ?? null, hmr: options.hmr !== false })
  if (modules) {
    const { html, entry } = readTemplate(root)
    writeFile(join(root, SHELL_FILE), renderShell(html, { scripts: [`${DEV_PREFIX}/@hmr-client.js`, `${DEV_PREFIX}/@fs/${relative(root, entry)}`] }))
  }

  let nitro: Awaited<ReturnType<typeof createNitro>> | undefined
  let server: ReturnType<typeof createDevServer> | undefined
  let listener: ReturnType<ReturnType<typeof createDevServer>['listen']> | undefined
  let serverStartedAt = 0
  let serverBuiltAt = 0
  // The routes as they were last read, and what is said of the ones somebody is still writing: once, until it changes.
  const routes = new Map<string, RouteState>()
  const sayMissing = ({ file, missing }: RouteState) => {
    if (missing.join() === (routes.get(file)?.missing.join() ?? '') || missing.length === 0) return
    const line = `${file} is not finished (no ${missing.map((part) => `\`${part}\``).join(', no ')}): it answers with an error, and the others go on.`
    recorder?.record('error', line)
    log(line)
  }
  const readConfig = async (signal?: AbortSignal) => {
    const { nitro: fellow, routes: read } = await readApplication(root, signal)
    read.forEach(sayMissing)
    routes.clear()
    for (const route of read) routes.set(route.file, route)
    return appNitroConfig(root, { dev: true, fellow, modulePort: modules?.port, logLevel: 2, allow: options.allow })
  }
  type Config = Awaited<ReturnType<typeof readConfig>>
  /** What the server that runs was started with. `null` while there is none. */
  let running: Config | null = null
  /** What a server is made of, besides the code that Nitro watches by itself. */
  const partsOf = ({ handlers, virtual }: Config) => JSON.stringify([handlers, virtual['#fellow/app'](), virtual['#fellow/ssr']()])
  const stopNitro = async () => {
    running = null
    // Drop open connections (the HMR event stream of every open tab): a plain close waits for them. Each tab
    // reconnects to the new server and reloads (see the client's `onopen`). After a failed start some are closed already.
    await listener?.close(true).catch(() => {})
    await server?.close().catch(() => {})
    await nitro?.close().catch(() => {})
  }
  const startNitro = async (config: Config) => {
    nitro = await createNitro(config as never)
    showAccessNotices(nitro.logger, log)
    nitro.hooks.hook('dev:start', () => { serverStartedAt = performance.now() })
    nitro.hooks.hook('dev:reload', () => { serverBuiltAt = performance.now() })
    // The page then shows why it failed.
    nitro.hooks.hook('dev:error', () => { serverBuiltAt = performance.now() })
    server = createDevServer(nitro)
    listener = server.listen({ port, hostname, bun: { idleTimeout: devIdleTimeout(root) } })
    await listener.ready()
    await prepare(nitro)
    await buildNitro(nitro)
    running = config
  }
  // The server lists these files when it is made (module manifests, route handlers and what the boot module imports), and the
  // client types list the pages. What changed is told by the disk, not by the event: Bun's fs.watch reports a created file as
  // `change` and a deleted one as `rename`, says nothing of the files in a folder that was moved, and editors save by renaming.
  const list = (...patterns: string[]) => patterns.flatMap((pattern) => [...new Bun.Glob(pattern).scanSync({ cwd: root })]).sort().join('\n')
  const listServerFiles = () => list('modules/*/module.ts', 'modules/*/{routes,listeners,jobs,workflows,schedules,channels}/**/*.ts')
  const listPages = () => list('modules/*/pages/**/*.{vue,tsx}')
  let serverFiles = listServerFiles()
  let pages = listPages()
  try {
    const [config] = await Promise.all([readConfig(), modules?.prepare()])
    recorder.setReady({ clientReady: true })
    await startNitro(config)
  } catch (error) {
    recorder.record('error', `dev server boot failed: ${error instanceof Error ? error.message : String(error)}`)
    await stopNitro()
    recorder.cleanup()
    modules?.stop()
    throw error
  }
  recorder.setReady({ serverReady: true, url })
  /** Resolves once a server rebuild caused by a change at `since` finished (or none started within 400 ms). */
  const serverSettled = async (since: number) => {
    const deadline = performance.now() + 400
    while (serverStartedAt < since && performance.now() < deadline) await Bun.sleep(10)
    if (serverStartedAt < since) return
    const done = performance.now() + 10_000
    while (serverBuiltAt < serverStartedAt && performance.now() < done) await Bun.sleep(10)
  }

  /** Whether a saved route says another id or address than the server and the types of the client have. */
  const routesSayOther = async (files: string[], signal: AbortSignal) => {
    let other = false
    const saved = files.filter((file) => /\/modules\/[^/]+\/routes\/.+\.ts$/.test(file)).map((file) => relative(root, file))
    for (const route of await readRoutes(root, saved, signal)) {
      const before = routes.get(route.file)
      sayMissing(route)
      if (route.missing.length === 0 && route.says !== before?.says) other = true
      routes.set(route.file, { ...route, says: before?.says ?? '' })
    }
    return other
  }

  /** The files say what the server does not have yet: a reading that failed, or that another save interrupted. */
  let behind = false
  /** The last failure that was told. */
  let told: string | null = null
  const fail = (error: unknown) => {
    const message = error instanceof Error ? error.message : String(error)
    if (message === told) return
    told = message
    const what = running ? 'the server goes on as it was' : 'server restart failed'
    recorder.record('error', `${what}: ${message}`)
    log(`${what}: ${message.split('\n').slice(0, 2).map((line) => line.trim()).join(' ')} Save a file to retry.`)
  }
  /** Makes the server again when it no longer is what the files say. False when the one that runs goes on. */
  const restart = async (files: string[], signal: AbortSignal): Promise<boolean> => {
    // Everything is read before the server that runs is closed: a file that somebody is still writing leaves it as it is.
    const [config] = await Promise.all([readConfig(signal), options.onRoutesChanged?.(signal)])
    behind = false
    if (running && partsOf(config) === partsOf(running)) return false
    const why = `restarting the server: ${files.map((file) => relative(root, file)).join(', ')}`
    log(why)
    recorder.incrementRebuilds()
    recorder.record('route-restart', why)
    await stopNitro()
    await startNitro(config)
    told = null
    recorder.setReady({ serverReady: true })
    modules?.broadcast({ type: 'reload' })
    return true
  }

  const changed = new Set<string>()
  let changedAt = 0
  /** Ends the reading in progress: another save makes it old. */
  let reading: AbortController | null = null
  let closing = false
  const update = async () => {
    const batch = [...changed]
    const at = changedAt
    changed.clear()
    if (closing || batch.length === 0) return
    const { signal } = (reading = new AbortController())
    try {
      const listed = listServerFiles()
      if (listed !== serverFiles) behind = true
      serverFiles = listed
      const says = await routesSayOther(batch, signal)
      if ((says || behind) && (await restart(batch, signal))) return
    } catch (error) {
      behind = true
      if (signal.aborted) {
        // The next reading has these files too.
        for (const file of batch) changed.add(file)
        return
      }
      fail(error)
    } finally {
      reading = null
    }
    // A new or deleted page component changes the page index in src/fellow.gen.ts, which nothing imports yet:
    // regenerate it and reload, so the page resolves without restarting `fellow dev` or running `fellow types`.
    const listed = listPages()
    const pagesChanged = listed !== pages
    pages = listed
    if (pagesChanged) await options.onPagesChanged?.()
    // A component may give its types to another one, which only a reload compiles again.
    const hot = modules && !pagesChanged ? batch.filter((file) => modules.isBoundary(file) && existsSync(file) && !typeFiles.has(file)) : []
    if (modules && hot.length > 0 && hot.length === batch.length) {
      for (const file of hot) modules.hotUpdate(file)
      return
    }
    // Nitro watches the modules of the server, and a file that only gives a component its types is not one of them.
    if (running && running.virtual['#fellow/ssr']() !== NO_SSR && batch.some((file) => typeFiles.has(file))) await nitro?.hooks.callHook('build:reload')
    await serverSettled(at)
    modules?.broadcast({ type: 'reload' })
    const files = batch.map((file) => relative(root, file)).join(', ')
    recorder.incrementRebuilds()
    recorder.record('reload', `reloaded: ${files}`)
    log(`reloaded: ${files}`)
  }
  let pending: ReturnType<typeof setTimeout> | undefined
  // One at a time: a restart in the middle of another would find the port taken.
  let updating = Promise.resolve()
  const watcher = watch(root, { recursive: true }, (_event, name) => {
    if (!name || !isWatchedAppPath(String(name))) return
    changed.add(join(root, String(name)))
    changedAt = performance.now()
    if (String(name).endsWith('.ts')) reading?.abort()
    clearTimeout(pending)
    pending = setTimeout(() => {
      updating = updating.then(update).catch((error) => log(`could not follow the last change: ${error instanceof Error ? error.message : String(error)}`))
    }, 30)
  })

  recorder.record('ready', `dev server ready on ${url}`)
  log(`dev server ready on ${url}`)
  return {
    url,
    async close() {
      closing = true
      watcher.close()
      clearTimeout(pending)
      reading?.abort()
      // A server that is being made would stay open.
      await updating
      // Open browser tabs keep the HMR event stream alive, and a plain close waits for it forever: stop the module
      // server and drop active connections, so Ctrl+C or SIGTERM ends `fellow dev` with a tab still open.
      modules?.stop()
      await stopNitro()
      recorder.cleanup()
    },
  }
}

interface ModuleServerOptions { hmr: boolean; log: (line: string) => void; recorder?: () => DevRecorder | undefined }

/** Serves app modules, pre-bundled dependencies and the HMR channel. Exposed for tests. */
export function createModuleServer(root: string, options: ModuleServerOptions) {
  const deps = new Set<string>()
  let depsOutputs = new Map<string, string>()
  let depsVersion = 0
  let depsBuild: Promise<void> | null = null
  const versions = new Map<string, number>()
  const clients = new Set<ReadableStreamDefaultController<Uint8Array>>()
  const tsTranspiler = new Bun.Transpiler({ loader: 'ts', target: 'browser', define: vueDefines(false) })
  const tsxTranspiler = new Bun.Transpiler({ loader: 'tsx', target: 'browser', autoImportJSX: true, define: vueDefines(false) })

  const broadcast = (event: object) => {
    const frame = new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`)
    for (const client of clients) client.enqueue(frame)
  }
  // The event stream reaches the browser through the Nitro dev server, whose Bun.serve closes a request idle for 10 s.
  // A comment every few seconds keeps it open: the client reloads when the stream reconnects (server restarts), so a
  // stream dropped for idleness would reload the page.
  const ping = new TextEncoder().encode(': ping\n\n')
  const heartbeat = setInterval(() => {
    for (const client of clients) {
      try {
        client.enqueue(ping)
      } catch {
        clients.delete(client)
      }
    }
  }, 4000)
  heartbeat.unref?.()

  const rebuildDeps = () => {
    depsBuild = (async () => {
      const started = performance.now()
      try {
        depsOutputs = await bundleDependencies(root, [...deps])
        depsVersion++
        const msg = `pre-bundled ${deps.size} dependencies in ${Math.round(performance.now() - started)} ms`
        options.recorder?.()?.record('bundle', msg)
        options.log(msg)
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error)
        options.recorder?.()?.record('error', msg)
        throw error
      }
    })()
    return depsBuild
  }

  /** Transforms one app module and rewrites its imports. Unknown bare imports are added to the dependencies. */
  async function transform(file: string, query: URLSearchParams): Promise<{ code: string; bare: string[]; local: string[] }> {
    const rel = relative(root, file)
    const url = `${DEV_PREFIX}/@fs/${rel}`
    const hot = `import { __fellowHot as __hot } from '${DEV_PREFIX}/@hmr-client.js'\nconst __fellowHot = __hot(${JSON.stringify(url)})\n`
    let code: string
    if (file.endsWith('.vue')) {
      const sfc = compileSfc(file, readFileSync(file, 'utf8'), { hmr: true })
      code = hot + (sfc.css ? `__fellowHot.css(${JSON.stringify(sfc.id)}, ${JSON.stringify(rewriteCssUrls(sfc.css, root, dirname(file)))})\n` : '') + sfc.code
    } else if (/\.(css|s[ac]ss)$/.test(file)) {
      const css = file.endsWith('.css') ? readFileSync(file, 'utf8') : await compileSass(file)
      code = `${hot}__fellowHot.css(${JSON.stringify(rel)}, ${JSON.stringify(rewriteCssUrls(css, root, dirname(file)))})\n`
    } else if (ASSET.test(file) || query.has('url')) {
      code = `export default ${JSON.stringify(`${DEV_PREFIX}/@raw/${rel}`)}\n`
    } else if (extname(file) === '.tsx' || extname(file) === '.jsx') {
      code = tsxTranspiler.transformSync(readFileSync(file, 'utf8'))
    } else {
      code = tsTranspiler.transformSync(readFileSync(file, 'utf8'))
    }
    return rewriteImports(code, dirname(file))
  }

  function rewriteImports(code: string, dir: string) {
    const bare: string[] = []
    const local: string[] = []
    const swap = (spec: string) => {
      if (spec.startsWith(DEV_PREFIX)) return spec
      if (spec.startsWith('.') || spec.startsWith('/') || spec.startsWith('~/')) {
        const target = Bun.resolveSync(spec.startsWith('~/') ? `./${spec.slice(2)}` : spec, spec.startsWith('~/') ? root : dir)
        if (!target.startsWith(root + sep) || target.includes(`${sep}node_modules${sep}`)) throw new Error(`import "${spec}" resolves outside the application (${target})`)
        local.push(target)
        return `${DEV_PREFIX}/@fs/${relative(root, target)}`
      }
      bare.push(spec)
      return `${DEV_PREFIX}/@deps/${depId(spec)}.js?v=${depsVersion}`
    }
    const rewritten = code
      .replace(/(\bfrom\s*|\bimport\s*)(["'])([^"']+)\2/g, (_m, head, quote, spec) => `${head}${quote}${swap(spec)}${quote}`)
      .replace(/\bimport\(\s*(["'])([^"']+)\1\s*\)/g, (_m, quote, spec) => `import(${quote}${swap(spec)}${quote})`)
    return { code: rewritten, bare, local }
  }

  /** Follows the module graph from the entry (static and dynamic imports) to find every dependency up front. */
  async function crawl(entry: string) {
    const seen = new Set<string>()
    const queue = [entry]
    while (queue.length) {
      const file = queue.pop()!
      if (seen.has(file)) continue
      seen.add(file)
      try {
        const { bare, local } = await transform(file, new URLSearchParams())
        for (const spec of bare) deps.add(spec)
        queue.push(...local)
      } catch (error) {
        const msg = `could not analyse ${relative(root, file)}: ${error instanceof Error ? error.message : String(error)}`
        options.recorder?.()?.record('error', msg, relative(root, file))
        options.log(msg)
      }
    }
    return seen.size
  }

  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    idleTimeout: 0,
    async fetch(request) {
      const url = new URL(request.url)
      const path = url.pathname.slice(DEV_PREFIX.length)
      try {
        if (path.startsWith('/@deps/')) {
          await depsBuild
          const code = depsOutputs.get(path.slice('/@deps/'.length))
          return code === undefined ? new Response('unknown dependency', { status: 404 }) : js(code)
        }
        if (path === '/@status' && request.method === 'GET') {
          const snapshot = options.recorder?.()?.snapshot() ?? null
          return new Response(JSON.stringify(snapshot), { headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } })
        }
        if (path === '/@report' && request.method === 'POST') {
          try {
            const payload = (await request.json()) as { message?: unknown; file?: unknown }
            if (typeof payload.message === 'string' && payload.message.trim()) {
              options.recorder?.()?.record('client-error', payload.message.trim(), typeof payload.file === 'string' ? payload.file : undefined)
            }
          } catch {
            // Malformed error reports are ignored.
          }
          return new Response(null, { status: 204 })
        }
        if (path === '/@hmr-client.js') return js(HMR_CLIENT.replace('__HMR_ENABLED__', String(options.hmr)))
        if (path === '/@events') {
          let self: ReadableStreamDefaultController<Uint8Array>
          return new Response(new ReadableStream<Uint8Array>({
            start(controller) { self = controller; controller.enqueue(new TextEncoder().encode('retry: 300\n\n')); clients.add(controller) },
            cancel() { clients.delete(self) },
          }), { headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-store' } })
        }
        const file = resolve(root, decodeURIComponent(path.replace(/^\/@(fs|raw)\//, '')))
        if (!isServableDevFile(root, file) || !existsSync(file) || !statSync(file).isFile()) return new Response('not found', { status: 404 })
        if (path.startsWith('/@raw/')) return new Response(Bun.file(file), { headers: { 'cache-control': 'no-store' } })
        if (path.startsWith('/@fs/')) {
          const result = await transform(file, url.searchParams)
          const missing = result.bare.filter((spec) => !deps.has(spec))
          if (missing.length) {
            for (const spec of missing) deps.add(spec)
            options.log(`new dependencies: ${missing.join(', ')}`)
            await rebuildDeps()
            broadcast({ type: 'reload' })
            return js((await transform(file, url.searchParams)).code)
          }
          return js(result.code)
        }
        return new Response('not found', { status: 404 })
      } catch (error) {
        const msg = `${path}: ${error instanceof Error ? error.message : String(error)}`
        const file = path.startsWith('/@fs/') ? decodeURIComponent(path.slice('/@fs/'.length)) : undefined
        options.recorder?.()?.record('error', msg, file)
        options.log(msg)
        return js(`throw new Error(${JSON.stringify(`[fellow] ${msg}`)})`, 500)
      }
    },
  })

  return {
    port: server.port!,
    broadcast,
    async prepare() {
      const started = performance.now()
      const count = await crawl(readTemplate(root).entry)
      await rebuildDeps()
      options.log(`analysed ${count} modules in ${Math.round(performance.now() - started)} ms`)
    },
    isBoundary: (file: string) => options.hmr && /\.(vue|css|s[ac]ss)$/.test(file),
    hotUpdate(file: string) {
      const rel = relative(root, file)
      const version = (versions.get(rel) ?? 0) + 1
      versions.set(rel, version)
      broadcast({ type: 'update', url: `${DEV_PREFIX}/@fs/${rel}?t=${version}`, file: rel })
      options.recorder?.()?.incrementHotUpdates()
      options.recorder?.()?.record('hmr', `hot update: ${rel}`, rel)
      options.log(`hot update: ${rel}`)
    },
    stop() {
      clearInterval(heartbeat)
      server.stop(true)
    },
  }
}

const js = (code: string, status = 200) => new Response(code, { status, headers: { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-store' } })

/** File name of a dependency's pre-bundled entry: `@inertiajs/vue3` → `@inertiajs__vue3`. */
export const depId = (spec: string) => spec.replace(/\//g, '__')

/**
 * Pre-bundles every dependency in one Bun.build with code splitting (shared code lands in common chunks, so each
 * package exists once in the page). ESM packages are re-exported with `export *`; CommonJS packages get explicit
 * named exports (they have none statically). Output stays in memory.
 */
export async function bundleDependencies(root: string, specs: string[]): Promise<Map<string, string>> {
  if (specs.length === 0) return new Map()
  const dir = join(root, '.fellow', 'deps')
  mkdirSync(dir, { recursive: true })
  const files: Record<string, string> = {}
  for (const spec of specs) files[join(dir, `${depId(spec)}.ts`)] = await wrapper(root, spec)
  const result = await Bun.build({
    entrypoints: Object.keys(files),
    files,
    root: dir,
    target: 'browser',
    format: 'esm',
    splitting: true,
    jsx: { development: true },
    define: vueDefines(false),
    naming: { entry: '[name].[ext]', chunk: 'chunk-[hash].[ext]', asset: 'asset-[hash].[ext]' },
    plugins: [aliasPlugin(root), vuePlugin({ production: false }), sassPlugin()],
  } as Parameters<typeof Bun.build>[0])
  if (!result.success) throw new Error(`dependency pre-bundle failed:\n${result.logs.map(String).join('\n')}`)
  const outputs = new Map<string, string>()
  for (const output of result.outputs) outputs.set(output.path.replace(/^\.\//, ''), await output.text())
  return outputs
}

async function bundleStyleDependency(resolved: string): Promise<string> {
  if (/\.s[ac]ss$/i.test(resolved)) return compileSass(resolved)
  try {
    const built = await Bun.build({ entrypoints: [resolved], target: 'browser', plugins: [sassPlugin()] })
    const cssOut = built.success ? built.outputs.find((output) => output.path.endsWith('.css')) : undefined
    if (cssOut) return await cssOut.text()
  } catch {
    // Fall back to raw CSS text if Bun.build cannot inline an external asset reference.
  }
  return readFileSync(resolved, 'utf8')
}

async function wrapper(root: string, spec: string): Promise<string> {
  const quoted = JSON.stringify(spec)
  let resolved: string
  try {
    resolved = Bun.resolveSync(spec, root)
  } catch {
    return `throw new Error(${JSON.stringify(`[fellow] cannot resolve dependency "${spec}" from the application`)})`
  }
  if (/\.(css|s[ac]ss)$/i.test(resolved)) {
    const css = await bundleStyleDependency(resolved)
    const id = `dep:${spec}`
    return [
      `const id = ${JSON.stringify(id)}`,
      `const css = ${JSON.stringify(css)}`,
      `if (typeof document !== 'undefined') {`,
      `  let style = document.querySelector('style[data-fellow-css="' + CSS.escape(id) + '"]')`,
      `  if (!style) { style = document.createElement('style'); style.dataset.fellowCss = id; document.head.appendChild(style) }`,
      `  style.textContent = css`,
      `}`,
      `export default css`,
    ].join('\n')
  }
  const source = readFileSync(resolved, 'utf8')
  const scan = (() => {
    try {
      return new Bun.Transpiler({ loader: resolved.endsWith('.tsx') ? 'tsx' : /\.ts$|\.mts$/.test(resolved) ? 'ts' : 'js' }).scan(source)
    } catch {
      return { exports: [] as string[], imports: [] }
    }
  })()
  const esm = /\.(mjs|mts|ts|tsx)$/.test(resolved) || scan.exports.length > 0 || /^\s*(import|export)\s/m.test(source)
  if (esm) return `export * from ${quoted}\n${scan.exports.includes('default') ? `export { default } from ${quoted}\n` : ''}`
  const names = Object.keys(require(resolved)).filter((name) => name !== 'default' && IDENT.test(name))
  return [`import * as m from ${quoted}`, 'const src = m.default ?? m', 'export default src', ...names.map((name) => `export const ${name} = src[${JSON.stringify(name)}]`)].join('\n')
}

// Browser runtime of the dev server: hot updates and reloads over Server-Sent Events.
const HMR_CLIENT = `
const enabled = __HMR_ENABLED__
const scriptHashes = new Map()
export function __fellowHot(url) {
  return {
    css(id, text) {
      let style = document.querySelector('style[data-fellow-css="' + CSS.escape(id) + '"]')
      if (!style) { style = document.createElement('style'); style.dataset.fellowCss = id; document.head.appendChild(style) }
      style.textContent = text
    },
    vue(component, id, scriptHash) {
      const runtime = globalThis.__VUE_HMR_RUNTIME__
      if (!runtime) return
      if (runtime.createRecord(id, component)) { scriptHashes.set(id, scriptHash); return }
      if (scriptHashes.get(id) === scriptHash) runtime.rerender(id, component.render)
      else runtime.reload(id, component)
      scriptHashes.set(id, scriptHash)
    },
  }
}
const reportError = (message, file) => {
  try {
    fetch('${DEV_PREFIX}/@report', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message: String(message), ...(file ? { file: String(file) } : {}) }),
      keepalive: true,
    }).catch(() => {})
  } catch {}
}
window.addEventListener('error', (event) => reportError(event.message || 'Unhandled browser error', event.filename))
window.addEventListener('unhandledrejection', (event) => {
  const reason = event.reason
  reportError(reason && reason.message ? reason.message : String(reason || 'Unhandled promise rejection'))
})
const events = new EventSource('${DEV_PREFIX}/@events')
// The stream drops when the server restarts (route files added or removed) and the browser reconnects on its own;
// the reload sent meanwhile is lost, so a reconnect reloads the page.
let connected = false
events.onopen = () => {
  if (connected) location.reload()
  connected = true
}
events.onmessage = async (message) => {
  const event = JSON.parse(message.data)
  if (event.type === 'update' && enabled) {
    try {
      await import(event.url)
      window.__fellowHotUpdates = (window.__fellowHotUpdates || 0) + 1
    } catch (error) {
      console.error('[fellow] hot update failed, reloading', error)
      reportError('hot update failed: ' + (error && error.message ? error.message : String(error)), event.file)
      location.reload()
    }
  } else {
    location.reload()
  }
}
`
