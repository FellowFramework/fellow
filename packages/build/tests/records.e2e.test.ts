// End-to-end proof of the Vite-free pipeline on examples/records: `fellow build` (Bun.build client + Nitro on
// the Bun builder) served by Bun, and `fellow dev` with state-preserving HMR, driven by a real browser.
// Every edited file is restored in `finally`. Needs Playwright's Chromium; skipped when it is not available.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'

const repo = join(import.meta.dir, '..', '..', '..')
const app = join(repo, 'examples', 'records')
const bin = join(repo, 'packages', 'cli', 'src', 'bin.ts')
const login = join(app, 'modules', 'accounts', 'pages', 'Login.vue')
const css = join(app, 'src', 'app.css')
const route = join(app, 'modules', 'accounts', 'routes', 'login.page.ts')

type Browser = { newPage(): Promise<Page>; close(): Promise<void> }
type Page = {
  goto(url: string): Promise<unknown>
  fill(selector: string, value: string): Promise<void>
  inputValue(selector: string): Promise<string>
  textContent(selector: string): Promise<string | null>
  evaluate<T>(fn: string): Promise<T>
  waitForFunction(fn: string, arg?: unknown, options?: { timeout: number }): Promise<unknown>
  on(event: 'pageerror', listener: (error: Error) => void): void
}

function loadChromium(): { launch(): Promise<Browser> } | undefined {
  const require = createRequire(join(import.meta.dir, 'noop.js'))
  for (const id of ['playwright', '/usr/local/lib/node_modules_global/playwright']) {
    try {
      return require(id).chromium
    } catch {}
  }
  return undefined
}
const chromium = loadChromium()

async function waitFor(url: string, timeout = 30_000): Promise<void> {
  const until = Date.now() + timeout
  while (Date.now() < until) {
    try {
      if ((await fetch(url)).status < 500) return
    } catch {}
    await Bun.sleep(100)
  }
  throw new Error(`timed out waiting for ${url}`)
}

function serve(args: string[], port: number, env: Record<string, string> = {}) {
  return Bun.spawn(['bun', bin, ...args], { cwd: app, stdout: 'pipe', stderr: 'pipe', env: { ...process.env, PORT: String(port), FELLOW_NO_LOG: '1', ...env } })
}

/** Edits a file for the duration of `body`, then restores the original bytes. */
async function editing(path: string, edit: (source: string) => string, body: () => Promise<void>): Promise<void> {
  const original = readFileSync(path, 'utf8')
  writeFileSync(path, edit(original))
  try {
    await body()
  } finally {
    writeFileSync(path, original)
  }
}

const marker = 'window.__fellowMarker'
const markerKept = () => `typeof ${marker} !== 'undefined'`

describe.skipIf(!chromium)('examples/records without Vite', () => {
  let browser: Browser
  beforeAll(async () => {
    // The example's pages import @fellowframework/ask, whose browser entry is its compiled dist/ (not in git).
    const ask = join(repo, 'packages', 'ask')
    if (!existsSync(join(ask, 'dist', 'element.js'))) expect(Bun.spawnSync(['bun', 'run', 'build'], { cwd: ask }).exitCode).toBe(0)
    browser = await chromium!.launch()
  })
  afterAll(async () => {
    await browser?.close()
  })

  test('fellow build produces an AOT Bun executable whose pages hydrate from Bun.build chunks', async () => {
    const build = Bun.spawnSync(['bun', bin, 'build', '--json'], { cwd: app, env: { ...process.env, FELLOW_NO_LOG: '1' } })
    expect(build.exitCode).toBe(0)
    const shell = readFileSync(join(app, '.fellow', 'shell.html'), 'utf8')
    expect(shell).toMatch(/<script type="module" src="\/_fellow\/main-[\w]+\.js"><\/script>/)
    expect(shell).toMatch(/<link rel="stylesheet" href="\/_fellow\/main-[\w]+\.css"/)
    expect(existsSync(join(app, '.output', 'server', 'index.mjs'))).toBe(true)
    expect(existsSync(join(app, '.output', 'aot', 'records'))).toBe(true)
    // No Vite anywhere in the server bundle.
    expect(readFileSync(join(app, '.output', 'server', 'index.mjs'), 'utf8')).not.toContain('vite')

    const port = 3611
    const server = Bun.spawn([join(app, '.output/aot/records')], { cwd: app, stdout: 'pipe', stderr: 'pipe', env: { ...process.env, PORT: String(port) } })
    try {
      await waitFor(`http://localhost:${port}/login`)
      const page = await browser.newPage()
      const errors: string[] = []
      page.on('pageerror', (error) => errors.push(error.message))
      await page.goto(`http://localhost:${port}/login`)
      await page.waitForFunction(`document.querySelector('h1')?.textContent === 'Sign in'`)
      // Hydrated: v-model is live.
      await page.fill('input[type=email]', 'a@b.c')
      expect(await page.inputValue('input[type=email]')).toBe('a@b.c')
      await page.goto(`http://localhost:${port}/no-such-page`)
      await page.waitForFunction(`document.body.textContent.includes('404')`)
      expect(errors).toEqual([])
    } finally {
      server.kill()
      await server.exited
    }
  }, 120_000)

  test('fellow dev: template edits keep state, CSS swaps, script edits remount, server edits reload', async () => {
    const port = 3612
    const dev = serve(['dev', '--port', String(port)], port)
    try {
      await waitFor(`http://localhost:${port}/login`)
      const page = await browser.newPage()
      await page.goto(`http://localhost:${port}/login`)
      await page.waitForFunction(`document.querySelector('h1')?.textContent === 'Sign in'`)
      expect(await page.evaluate<boolean>(`[...document.scripts].some((s) => s.src.includes('/_fellow/dev/'))`)).toBe(true)
      await page.fill('input[type=email]', 'kept@example.com')
      await page.evaluate(`${marker} = 1`)

      // 1. Template-only edit: Vue rerender, component state and page state survive.
      await editing(login, (s) => s.replace('<h1>Sign in</h1>', '<h1>Sign in now</h1>'), async () => {
        await page.waitForFunction(`document.querySelector('h1')?.textContent === 'Sign in now'`, undefined, { timeout: 15_000 })
        expect(await page.inputValue('input[type=email]')).toBe('kept@example.com')
        expect(await page.evaluate<boolean>(markerKept())).toBe(true)
        expect(await page.evaluate<number>('window.__fellowHotUpdates')).toBeGreaterThan(0)
      })
      await page.waitForFunction(`document.querySelector('h1')?.textContent === 'Sign in'`, undefined, { timeout: 15_000 })

      // 2. CSS edit: stylesheet swapped in place, no reload.
      await editing(css, (s) => `${s}\nh1 { letter-spacing: 7px; }\n`, async () => {
        await page.waitForFunction(`getComputedStyle(document.querySelector('h1')).letterSpacing === '7px'`, undefined, { timeout: 15_000 })
        expect(await page.evaluate<boolean>(markerKept())).toBe(true)
        expect(await page.inputValue('input[type=email]')).toBe('kept@example.com')
      })

      // 3. Script edit: the component is re-created (its state resets), the page is not reloaded.
      await editing(login, (s) => s.replace("{ email: '', password: '' }", "{ email: 'script@example.com', password: '' }"), async () => {
        await page.waitForFunction(`document.querySelector('input[type=email]')?.value === 'script@example.com'`, undefined, { timeout: 15_000 })
        expect(await page.evaluate<boolean>(markerKept())).toBe(true)
      })
      await page.waitForFunction(`document.querySelector('input[type=email]')?.value === ''`, undefined, { timeout: 15_000 })

      // 4. Server edit: full reload once Nitro has rebuilt, the new server answer is rendered.
      await editing(route, (s) => s.replace("summary: 'Sign-in page'", "summary: 'Sign-in page (edited)'"), async () => {
        await page.waitForFunction(`typeof ${marker} === 'undefined'`, undefined, { timeout: 30_000 })
        await page.waitForFunction(`document.querySelector('h1')?.textContent === 'Sign in'`, undefined, { timeout: 15_000 })
      })

      // 5. New route file: contracts and types are regenerated and Nitro restarts with the route, no manual restart.
      const added = join(app, 'modules', 'accounts', 'routes', 'login-again.page.ts')
      // Unknown URLs get the client shell (its 404 page); a page route embeds its page object with the component.
      const served = () => fetch(`http://localhost:${port}/login-again`).then((r) => r.text()).then((html) => html.includes('accounts/Login')).catch(() => false)
      expect(await served()).toBe(false)
      writeFileSync(added, readFileSync(route, 'utf8').replace("'accounts.login.show'", "'accounts.login.again'").replace("path: '/login'", "path: '/login-again'"))
      try {
        const until = Date.now() + 30_000
        let ok = false
        while (Date.now() < until && !(ok = await served())) await Bun.sleep(200)
        expect(ok).toBe(true)
        expect(readFileSync(join(app, 'src', 'fellow.gen.ts'), 'utf8')).toContain('accounts.login.again')
      } finally {
        unlinkSync(added)
      }
      // Removing it restarts Nitro again and the route is gone.
      const until = Date.now() + 30_000
      let gone = false
      while (Date.now() < until && !(gone = !(await served()))) await Bun.sleep(200)
      expect(gone).toBe(true)
      await waitFor(`http://localhost:${port}/login`)
      expect(readFileSync(join(app, 'src', 'fellow.gen.ts'), 'utf8')).not.toContain('accounts.login.again')
    } finally {
      dev.kill()
      await dev.exited
    }
  }, 180_000)

  test('negative control: with --no-hmr a template edit reloads the page and loses state', async () => {
    const port = 3613
    const dev = serve(['dev', '--port', String(port), '--no-hmr'], port)
    try {
      await waitFor(`http://localhost:${port}/login`)
      const page = await browser.newPage()
      await page.goto(`http://localhost:${port}/login`)
      await page.waitForFunction(`document.querySelector('h1')?.textContent === 'Sign in'`)
      await page.fill('input[type=email]', 'lost@example.com')
      await page.evaluate(`${marker} = 1`)
      await editing(login, (s) => s.replace('<h1>Sign in</h1>', '<h1>Sign in now</h1>'), async () => {
        await page.waitForFunction(`document.querySelector('h1')?.textContent === 'Sign in now'`, undefined, { timeout: 30_000 })
        expect(await page.evaluate<boolean>(markerKept())).toBe(false)
        expect(await page.inputValue('input[type=email]')).toBe('')
      })
    } finally {
      dev.kill()
      await dev.exited
    }
  }, 120_000)
})
