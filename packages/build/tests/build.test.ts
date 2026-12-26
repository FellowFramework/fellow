import { expect, test } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { buildApp, buildClient, compileSfc, hasClientEntry, isWatchedAppPath, readTemplate, renderShell } from '../src'
import { whyRefused } from '../src/vue'
import { createSSRApp } from 'vue'
import { renderToString } from 'vue/server-renderer'
import { bundleDependencies, createModuleServer, DEV_PREFIX, depId, devIdleTimeout, isServableDevFile, rewriteCssUrls, startDev } from '../src/dev'
import { appNitroConfig } from '../src/nitro'
import { prerenderRoutes } from '@fellowframework/core/nitro'

// A port the OS reports free right now; a fixed or pid-derived port collides with whatever else is listening.
const freePort = () => {
  const probe = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response() })
  const port = probe.port!
  probe.stop(true)
  return port
}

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
  expect(hot.code).toContain('__sfc__.render = __sfc_render')
  expect(hot.code).toContain(`__fellowHot.vue(__sfc__, "${hot.id}", "${hot.scriptHash}")`)
  // A template-only edit keeps the script hash (re-render with state); a script edit changes it (reload).
  expect(compileSfc('/app/A.vue', SFC.replace('n {{', 'clicks {{'), { hmr: true }).scriptHash).toBe(hot.scriptHash)
  expect(compileSfc('/app/A.vue', SFC.replace('ref<number>(1)', 'ref<number>(2)'), { hmr: true }).scriptHash).not.toBe(hot.scriptHash)
})

test('compileSfc: the props of a page may have a type of another file, of a package, and of a file that changes', () => {
  const dir = join(import.meta.dir, `.tmp-props-${process.pid}`)
  const write = (file: string, text: string) => {
    mkdirSync(join(dir, file, '..'), { recursive: true })
    writeFileSync(join(dir, file), text)
  }
  const props = (source: string, type = 'Note', options = {}) =>
    [...(/props: \{([\s\S]*?)\n? *\},? *\n? *setup/.exec(compileSfc(join(dir, 'modules/notes/pages/Note.vue'), `<script setup lang="ts">\nimport type { ${type.split(/\W/)[0]} } from '${source}'\ndefineProps<${type}>()\n</script>\n<template><p /></template>`, options).code)?.[1] ?? '').matchAll(/(\w+): \{/g)].map(([, name]) => name)
  try {
    write('package.json', '{ "name": "notes", "type": "module" }')
    write('tsconfig.json', '{ "compilerOptions": { "paths": { "~/*": ["./*"] } } }')
    write('modules/notes/lib/base.ts', 'export interface Base { id: string }\n')
    write('modules/notes/lib/types.ts', "import type { Base } from './base'\nexport interface Note extends Base { title: string; tags?: string[] }\n")
    write('node_modules/scales/package.json', '{ "name": "scales", "type": "module", "exports": { ".": { "types": "./index.d.ts", "default": "./index.js" } } }')
    write('node_modules/scales/index.js', 'export {}\n')
    write('node_modules/scales/index.d.ts', 'export interface Weight { grams: number }\n')
    // Many packages have their types in a folder of their own, and say where.
    write('node_modules/@scales/units/package.json', '{ "name": "@scales/units", "typings": "types/index.d.ts", "main": "dist/index.js" }')
    write('node_modules/@scales/units/types/index.d.ts', "export * from './length'\n")
    write('node_modules/@scales/units/types/length.d.ts', 'export interface Length { metres: number }\n')
    write('node_modules/@scales/units/dist/package.json', '{ "type": "commonjs" }')
    write('node_modules/@scales/units/dist/index.js', 'module.exports = {}\n')
    write('node_modules/nested/package.json', '{ "name": "nested", "type": "module", "exports": { "./time": { "import": { "types": "./types/time.d.ts", "default": "./dist/time.js" } } } }')
    write('node_modules/nested/types/time.d.ts', 'export interface Time { seconds: number }\n')
    write('node_modules/nested/dist/time.js', 'export {}\n')
    // One entry without its name, and the two kinds of import inside `types`.
    write('node_modules/single/package.json', '{ "name": "single", "type": "module", "exports": { "types": { "import": "./types/index.d.ts" }, "default": "./dist/index.js" } }')
    write('node_modules/single/types/index.d.ts', 'export interface Angle { degrees: number }\n')
    write('node_modules/single/dist/index.js', 'export {}\n')
    for (const options of [{}, { hmr: true }, { ssr: true }, { production: true }]) {
      expect([options, props('@scales/units', 'Length', options), props('nested/time', 'Time', options), props('single', 'Angle', options)]).toEqual([options, ['metres'], ['seconds'], ['degrees']])
      expect([options, props('../lib/types', 'Note', options)]).toEqual([options, ['title', 'tags', 'id']])
      expect([options, props('~/modules/notes/lib/types', 'Note & { open: boolean }', options)]).toEqual([options, ['title', 'tags', 'id', 'open']])
      expect([options, props('scales', 'Weight', options)]).toEqual([options, ['grams']])
    }
    // `~/` is the application, and not whatever folder has a file by that path.
    write('modules/notes/lib/shared.ts', 'export interface Shared { wrong: string }\n')
    expect(() => props('~/lib/shared', 'Shared')).toThrow('Failed to resolve import source')
    write('lib/shared.ts', 'export interface Shared { right: string }\n')
    expect(props('~/lib/shared', 'Shared')).toEqual(['right'])
    // What was read of another file is read again, also after the compiler refused the component.
    expect(() => props('../lib/types', 'Later')).toThrow('Unresolvable type')
    write('modules/notes/lib/types.ts', 'export interface Later { at: string }\n')
    expect(props('../lib/types', 'Later')).toEqual(['at'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('compileSfc: every kind of component draws its template, on the server and in the browser', async () => {
  const dir = join(import.meta.dir, `.tmp-kinds-${process.pid}`)
  const template = '<template>\n  <p>{{ title }} {{ up }}</p>\n</template>\n'
  const kinds = {
    setup: `<script setup lang="ts">\nconst props = defineProps<{ title: string }>()\nconst up = props.title.toUpperCase()\n</script>\n${template}`,
    defineComponent: `<script lang="ts">\nimport { defineComponent } from 'vue'\nexport default defineComponent({ props: { title: { type: String, required: true } }, setup: (props) => ({ up: props.title.toUpperCase() as string }) })\n</script>\n${template}`,
    options: `<script lang="ts">\n// Before \`export default\` there may be a comment that says it.\nexport default { props: { title: String }, data() { return { up: (this as unknown as { title: string }).title.toUpperCase() } } }\n</script>\n${template}`,
    both: `<script lang="ts">\nexport const fixed = 'HELLO'\nexport default { inheritAttrs: false }\n</script>\n<script setup lang="ts">\ndefineProps<{ title: string }>()\nconst up = fixed\n</script>\n${template}`,
    // The function that the template becomes does not take the name of another one of the file.
    ownRender: `<script lang="ts">\nconst render = (text: string) => text.toUpperCase()\nfunction ssrRender() {}\nexport default { props: { title: String }, computed: { up(): string { return render((this as unknown as { title: string }).title) } }, methods: { ssrRender } }\n</script>\n${template}`,
    template: template.replace('{{ title }} {{ up }}', 'hello HELLO'),
  }
  try {
    mkdirSync(dir)
    for (const [kind, source] of Object.entries(kinds)) {
      for (const options of [{}, { production: true }, { hmr: true }]) {
        expect([kind, options, compileSfc(join(dir, `${kind}.vue`), source, options).code.includes('"p"')]).toEqual([kind, options, true])
      }
      for (const production of [false, true]) {
        const file = join(dir, `${kind}-${production}.mjs`)
        writeFileSync(file, compileSfc(join(dir, `${kind}.vue`), source, { ssr: true, production }).code)
        const { default: component } = (await import(file)) as { default: Parameters<typeof createSSRApp>[0] }
        expect([kind, production, await renderToString(createSSRApp(component, kind === 'template' ? {} : { title: 'hello' }))]).toEqual([kind, production, '<p>hello HELLO</p>'])
      }
      // What is wrong in the template stops the build, whoever holds it.
      expect([kind, whyRefused(join(dir, `${kind}.vue`), source.replace('</p>', '</p><p v-else>x</p>'))?.message]).toEqual([kind, 'v-else/v-else-if has no adjacent v-if or v-else-if.'])
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('whyRefused: what the compiler says, and the line', () => {
  const page = (script: string, template: string) => `<script setup lang="ts">\n${script}\n</script>\n\n<template>\n  ${template}\n</template>\n`
  expect(whyRefused('/app/A.vue', page('defineProps<{ title: string }>()', '<p>{{ title }}</p>'))).toBeNull()
  expect(whyRefused('/app/A.vue', page('', '<div><span></div>'))).toEqual({ message: 'Element is missing end tag.', line: 6 })
  expect(whyRefused('/app/A.vue', page('', '<p>{{ 1 + }}</p>'))).toMatchObject({ message: expect.stringContaining('Error parsing JavaScript expression'), line: 6 })
  expect(whyRefused('/app/A.vue', page('export const x = 1', '<p />'))).toMatchObject({ message: expect.stringContaining('cannot contain ES module exports'), line: 2 })
  expect(whyRefused('/app/A.vue', page('const load = () => ({ a: 1 })\ndefineProps<ReturnType<typeof load>>()', '<p />'))).toMatchObject({ message: expect.stringContaining('Unresolvable type reference'), line: 3 })
  expect(whyRefused('/app/A.vue', page('', '<b />\n  <p v-else>x</p>'))).toEqual({ message: 'v-else/v-else-if has no adjacent v-if or v-else-if.', line: 7 })
  // The server refuses what the browser takes, so it is asked only when it draws the page.
  expect(whyRefused('/app/A.vue', page('', '<Teleport><p>x</p></Teleport>'))).toBeNull()
  expect(whyRefused('/app/A.vue', page('', '<Teleport><p>x</p></Teleport>'), true)).toEqual({ message: "Missing the 'to' prop on teleport element.", line: 6 })
  expect(whyRefused('/app/A.vue', '')).toMatchObject({ message: expect.stringContaining('At least one <template> or <script> is required') })
  // The line has as many digits as it needs, and what the message shows as an example is not the file.
  expect(whyRefused('/app/A.vue', page(`${'\n'.repeat(1200)}export const x = 1`, '<p />'))).toMatchObject({ line: 1202 })
  expect(whyRefused('/app/A.vue', page("import type { Base } from './none'\ninterface Props extends Base { title: string }\ndefineProps<Props>()", '<p />'))).toEqual({ message: 'Failed to resolve extends base type.', line: 3 })
  expect(whyRefused('/app/A.vue', page('const a = ', '<p />'))).toMatchObject({ message: expect.stringMatching(/^Unexpected token/), line: 3 })
  for (const [css, message] of [['p { color: red; } }', 'Unexpected }'], ['p {', 'Unclosed block']] as const) {
    expect(whyRefused('/app/A.vue', `${page('', '<p />')}\n<style scoped>\n\n${css}\n</style>\n`)).toEqual({ message, line: 11 })
  }
  // The build says it too, also of a component whose template is compiled apart.
  for (const source of [page('', '<b v-else />'), page('export default {}', '<b v-else />').replace(' setup', '')]) {
    expect(() => compileSfc('/app/A.vue', source)).toThrow('/app/A.vue:6: v-else/v-else-if has no adjacent v-if or v-else-if.')
  }
  expect(() => compileSfc('/app/A.vue', page('export const x = 1', '<p />'))).toThrow(/\n\/app\/A\.vue\n(?:.*\n)*2 +\| +export const x = 1\n/)
})

test('compileSfc: template-only and script-only components', () => {
  expect(compileSfc('/app/T.vue', '<template><p>hi</p></template>').code).toContain('__sfc__.render = __sfc_render')
  expect(compileSfc('/app/T.vue', '<template><p>hi</p></template>', { ssr: true }).code).toContain('__sfc__.ssrRender = __sfc_render')
})

test('compileSfc: vapor attribute enables inline compilation and __vapor flag in HMR mode', () => {
  const vaporSfc = `<script setup lang="ts" vapor>\nconst msg = 'hi'\n</script>\n<template><p>{{ msg }}</p></template>`
  const hot = compileSfc('/app/V.vue', vaporSfc, { hmr: true })
  expect(hot.code).toContain('__sfc__.__vapor = true')
  expect(hot.code).not.toContain('__sfc__.render = render')
  expect(hot.code).toContain(`__fellowHot.vue(__sfc__, "${hot.id}", "${hot.scriptHash}")`)
  const templateOnly = compileSfc('/app/VT.vue', '<template vapor><p>hi</p></template>', { hmr: true })
  expect(templateOnly.code).toContain('__sfc__.__vapor = true')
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
    // For the errors of production: where each line came from, and nothing of what it says.
    const maps = JSON.parse(readFileSync(join(root, '.output/server/stack-maps.json'), 'utf8')) as Record<string, { sources: string[]; sourcesContent?: unknown }>
    expect(maps['index.mjs']!.sources.some((source) => /^\.\.\/\.\.\/modules\//.test(source))).toBe(true)
    expect(Object.values(maps).some((map) => 'sourcesContent' in map)).toBe(false)
    expect([...new Bun.Glob('**/*.map').scanSync(join(root, '.output'))]).toEqual([])
    const scripts = [...new Bun.Glob('**/*.mjs').scanSync(join(root, '.output/server'))].map((file) => readFileSync(join(root, '.output/server', file), 'utf8'))
    expect(scripts.filter((text) => /^\/\/# sourceMappingURL=/m.test(text))).toEqual([])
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

test('buildClient writes stylesheet fonts as hashed files instead of data: URLs inlined in the CSS', async () => {
  const root = join(import.meta.dir, `.tmp-font-file-${process.pid}`)
  mkdirSync(join(root, 'src/fonts'), { recursive: true })
  mkdirSync(join(root, 'src/layouts'), { recursive: true })
  try {
    writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'font-file-test', type: 'module' }))
    writeFileSync(join(root, 'index.html'), '<html><head></head><body><div id="app"></div><script type="module" src="/src/main.ts"></script></body></html>')
    writeFileSync(join(root, 'src/main.ts'), "import './app.css'\nimport Shell from './layouts/Shell.vue'\nconsole.log(Shell)\n")
    // Small files: without the plugin Bun inlines both into the stylesheet, so a browser downloads every subset.
    writeFileSync(join(root, 'src/fonts/latin.woff2'), 'a'.repeat(2048))
    writeFileSync(join(root, 'src/fonts/ext.woff2'), 'b'.repeat(2048))
    writeFileSync(
      join(root, 'src/app.css'),
      [
        '@font-face { font-family: x; src: url(./fonts/latin.woff2) format("woff2"); unicode-range: U+0000-00FF }',
        '@font-face { font-family: x; src: url("fonts/ext.woff2?v=2") format("woff2"); unicode-range: U+0100-024F }',
        '@font-face { font-family: y; src: url(~/src/fonts/latin.woff2) format("woff2") }',
      ].join('\n'),
    )
    writeFileSync(join(root, 'src/layouts/Shell.vue'), '<template><main /></template>\n<style>@font-face { font-family: z; src: url(../fonts/ext.woff2) }</style>\n')
    const { manifest } = await buildClient(root, { production: true })
    const css = (await Promise.all(manifest.css.map((file) => Bun.file(join(root, 'public', file)).text()))).join('\n')
    expect(css).not.toContain('data:')
    const assets = readdirSync(join(root, 'public/_fellow/assets')).sort()
    expect(assets).toEqual([expect.stringMatching(/^ext-\w+\.woff2$/), expect.stringMatching(/^latin-\w+\.woff2$/)])
    const [ext, latin] = assets as [string, string]
    expect(css).toContain(`/_fellow/assets/${latin}`)
    expect(css).toContain(`/_fellow/assets/${ext}?v=2`)
    expect(css.split(`/_fellow/assets/${ext}`).length - 1).toBe(2) // app.css and the SFC <style>
    expect(await Bun.file(join(root, 'public/_fellow/assets', latin)).text()).toBe('a'.repeat(2048))

    // The name follows the content: a changed font gets a new URL, so a year-long cache never serves the old one.
    writeFileSync(join(root, 'src/fonts/latin.woff2'), 'c'.repeat(2048))
    await buildClient(root, { production: true })
    expect(readdirSync(join(root, 'public/_fellow/assets'))).not.toContain(latin)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('dev serves no dotfile, key or ignored directory, and points relative stylesheet url() at the file', async () => {
  const root = join(import.meta.dir, `.tmp-dev-files-${process.pid}`)
  mkdirSync(join(root, 'src/fonts'), { recursive: true })
  try {
    for (const file of ['src/fonts/a.woff2', 'modules/storage/pages/Files.vue', 'src/dist/x.ts', 'public/logo.svg']) {
      expect({ file, servable: isServableDevFile(root, join(root, file)) }).toEqual({ file, servable: true })
    }
    for (const file of ['.env', '.env.local', '.git/config', 'storage/x.txt', 'node_modules/x/index.js', '.output/server/index.mjs', 'certs/server.pem', 'src/tls.key']) {
      expect({ file, servable: isServableDevFile(root, join(root, file)) }).toEqual({ file, servable: false })
    }
    expect(isServableDevFile(root, join(root, '../outside.txt'))).toBe(false)
    const rewritten = rewriteCssUrls('a{b:url(./fonts/a.woff2)} c{d:url("fonts/b c.woff2?v=1#x")} e{f:url(/logo.svg)} g{h:url(data:image/png;base64,AA)} i{j:url(~/src/fonts/a.woff2)} k{l:url(../.env)}', root, join(root, 'src'))
    expect(rewritten).toBe(
      `a{b:url("${DEV_PREFIX}/@raw/src/fonts/a.woff2")} c{d:url("${DEV_PREFIX}/@raw/src/fonts/b%20c.woff2?v=1#x")} e{f:url(/logo.svg)} g{h:url(data:image/png;base64,AA)} i{j:url("${DEV_PREFIX}/@raw/src/fonts/a.woff2")} k{l:url(../.env)}`,
    )

    writeFileSync(join(root, 'index.html'), '<html><body><div id="app"></div><script type="module" src="/src/main.ts"></script></body></html>')
    writeFileSync(join(root, 'src/main.ts'), "import './app.css'\n")
    writeFileSync(join(root, 'src/app.css'), '@font-face { font-family: x; src: url(./fonts/a.woff2) }\n')
    writeFileSync(join(root, 'src/fonts/a.woff2'), 'font')
    writeFileSync(join(root, '.env'), 'PROBE=not-a-secret\n')
    const server = createModuleServer(root, { hmr: false, log: () => {} })
    try {
      await server.prepare()
      const get = (path: string) => fetch(`http://127.0.0.1:${server.port}${DEV_PREFIX}${path}`)
      expect((await get('/@raw/.env')).status).toBe(404)
      expect((await get('/@fs/.env')).status).toBe(404)
      expect(await (await get('/@fs/src/app.css')).text()).toContain(`${DEV_PREFIX}/@raw/src/fonts/a.woff2`)
      expect(await (await get('/@raw/src/fonts/a.woff2')).text()).toBe('font')
    } finally {
      server.stop()
    }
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
    writeFileSync(join(root, 'src/main.ts'), "import './app.css'\nexport const booted = true\n")
    writeFileSync(join(root, 'src/app.css'), '@font-face { font-family: x; src: url(./brand.woff2) }\n')
    writeFileSync(join(root, 'src/brand.woff2'), 'font')
    mkdirSync(join(root, 'public'), { recursive: true })
    writeFileSync(join(root, 'public/icon.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>')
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
    const port = freePort()
    proc = Bun.spawn(['bun', '.output/server/index.mjs'], {
      cwd: root,
      env: { ...process.env, PORT: String(port), HOST: '127.0.0.1' },
      stdout: 'pipe',
      stderr: 'pipe',
    })
    let ready = false
    // Up to 10 s: under a full suite run (nice 19) the server can take more than 4 s to listen.
    for (let i = 0; i < 100; i++) {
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

    // Hashed client files (scripts, styles, fonts) are cached for a year; a miss is never cached.
    const assets = readdirSync(join(root, 'public/_fellow/assets'))
    for (const path of [`/_fellow/assets/${assets[0]}`, ...readdirSync(join(root, 'public/_fellow')).filter((file) => /\.(js|css)$/.test(file)).map((file) => `/_fellow/${file}`)]) {
      const response = await fetch(`http://127.0.0.1:${port}${path}`)
      expect({ path, status: response.status, cache: response.headers.get('cache-control') }).toEqual({ path, status: 200, cache: 'public, max-age=31536000, immutable' })
    }
    expect((await fetch(`http://127.0.0.1:${port}/_fellow/missing-chunk.js`)).headers.get('cache-control')).toBe('no-store')

    // Other files of public/ keep their name when they change: kept, but checked before each use.
    const icon = await fetch(`http://127.0.0.1:${port}/icon.svg`)
    expect([icon.status, icon.headers.get('cache-control')]).toEqual([200, 'no-cache'])
    const again = await fetch(`http://127.0.0.1:${port}/icon.svg`, { headers: { 'if-none-match': icon.headers.get('etag')! } })
    expect([again.status, again.headers.get('cache-control')]).toEqual([304, 'no-cache'])
    expect((await fetch(`http://127.0.0.1:${port}/`)).headers.get('cache-control')).not.toBe('no-cache')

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

test('fellow dev answers other devices only when allowed, and shows the access code of a new one', async () => {
  const root = join(import.meta.dir, `.tmp-dev-access-${process.pid}`)
  mkdirSync(join(root, 'modules/home/routes'), { recursive: true })
  let dev: Awaited<ReturnType<typeof startDev>> | undefined
  try {
    writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'dev-access-test', private: true, type: 'module' }))
    writeFileSync(join(root, 'modules/home/module.ts'), `import { defineModule } from '@fellowframework/core'\nexport default defineModule({ id: 'home', name: 'Home', version: '0.1.0', fellow: '>=1.0.0-alpha.0' })\n`)
    writeFileSync(
      join(root, 'modules/home/routes/ping.get.ts'),
      `import { defineRoute, z } from '@fellowframework/core'\nexport default defineRoute({ id: 'home.ping.get', method: 'GET', path: '/api/home/ping', access: 'public', tenant: 'none', output: z.object({ ok: z.boolean() }), handler: () => ({ ok: true }) })\n`,
    )
    const lines: string[] = []
    const port = freePort()
    dev = await startDev(root, { port, hostname: '127.0.0.1', allow: ['app.test'], log: (line) => lines.push(line) })
    // Everything here comes from this computer: the Host header is what makes a request look like another device.
    const ask = (path: string, host: string, init: RequestInit = {}) =>
      fetch(`http://127.0.0.1:${port}${path}`, { redirect: 'manual', ...init, headers: { host: `${host}:${port}`, accept: 'text/html', ...(init.headers as Record<string, string>) } })
    expect((await ask('/api/home/ping', 'localhost')).status).toBe(200)
    expect((await ask('/api/home/ping', 'app.test')).status).toBe(200)
    expect((await ask('/api/home/ping', 'phone.test')).status).toBe(403)

    // The refused browser gets a page that asks for a code: it has to be in this terminal.
    const form = (fields: Record<string, string>) =>
      ask('/_nitro/access', 'phone.test', { method: 'POST', headers: { origin: `http://phone.test:${port}` }, body: new URLSearchParams(fields) })
    const page = await (await form({ action: 'request', return: '/api/home/ping' })).text()
    const notice = lines.find((line) => line.startsWith('Access code for ')) ?? ''
    const code = /│\s*([A-Z0-9]{4})\s*│/.exec(notice)?.[1] ?? ''
    expect(code).toHaveLength(4)
    const approved = await form({ action: 'verify', secret: /name="secret" value="([^"]+)"/.exec(page)?.[1] ?? '', code, return: '/api/home/ping' })
    expect({ status: approved.status, location: approved.headers.get('location') }).toEqual({ status: 303, location: '/api/home/ping' })
    const cookie = approved.headers.getSetCookie().map((value) => value.split(';')[0]).join('; ')
    expect((await ask('/api/home/ping', 'phone.test', { headers: { cookie } })).status).toBe(200)
  } finally {
    await dev?.close()
    rmSync(root, { recursive: true, force: true })
  }
}, 30_000)

test('a page that asks for the server by itself is drawn there, without `ssr` in app.ts', async () => {
  const root = join(import.meta.dir, `.tmp-ssr-alone-${process.pid}`)
  const write = (file: string, text: string) => {
    mkdirSync(join(root, file, '..'), { recursive: true })
    writeFileSync(join(root, file), text)
  }
  let server: ReturnType<typeof Bun.spawn> | undefined
  try {
    write('package.json', JSON.stringify({ name: 'ssr-alone-test', private: true, type: 'module' }))
    mkdirSync(join(root, 'node_modules/@fellowframework'), { recursive: true })
    symlinkSync(join(import.meta.dir, '../../vue'), join(root, 'node_modules/@fellowframework/vue'))
    write('index.html', '<html><head></head><body><div id="app"></div><script type="module" src="/src/main.ts"></script></body></html>')
    write('src/main.ts', `import { createFellowApp } from '@fellowframework/vue'\nimport { pages } from './fellow.gen'\nvoid createFellowApp({ pages })\n`)
    write('src/fellow.gen.ts', `export const pages = { 'home/Welcome': () => import('../modules/home/pages/Welcome.vue') }\n`)
    write('modules/home/module.ts', `import { defineModule } from '@fellowframework/core'\nexport default defineModule({ id: 'home', name: 'Home', version: '0.1.0', fellow: '>=1.0.0-alpha.0' })\n`)
    write(
      'modules/home/routes/welcome.page.ts',
      `import { definePage, z } from '@fellowframework/core'\nexport default definePage({ id: 'home.welcome', path: '/', component: 'home/Welcome', props: z.object({ first: z.string() }), access: 'public', tenant: 'none', ssr: true, handler: () => ({ first: 'one' }) })\n`,
    )
    write('modules/home/pages/Welcome.vue', '<script lang="ts">\nexport default { props: { first: String } }\n</script>\n<template><main>{{ first }}</main></template>\n<style scoped>\nmain { color: red }\n</style>\n')
    await buildApp(root, { logLevel: 0 })
    const port = freePort()
    server = Bun.spawn([process.execPath, join(root, '.output/server/index.mjs')], { env: { PATH: process.env.PATH!, PORT: String(port), NITRO_HOST: '127.0.0.1' }, stdout: 'ignore', stderr: 'ignore' })
    let html = ''
    for (let i = 0; i < 100 && !html; i++) {
      html = await fetch(`http://127.0.0.1:${port}/`).then((response) => response.text(), () => '')
      if (!html) await Bun.sleep(100)
    }
    expect(html).toMatch(/<main data-v-[0-9a-f]{8}>one<\/main>/)
  } finally {
    server?.kill()
    await server?.exited
    rmSync(root, { recursive: true, force: true })
  }
}, 30_000)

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
    const port = freePort()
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
    // Saved empty first (nothing to restart with yet: the server goes on as it was), then filled in: the next save
    // restarts it and the new content is read, not the empty module imported before.
    writeFileSync(join(root, 'modules/home/channels/later.ts'), '')
    expect(await waitFor(() => routes === 4)).toBe(true)
    await Bun.sleep(300)
    expect(await fetch(`http://127.0.0.1:${port}/api/home/ping`).then((response) => response.status, () => 0)).toBe(200)
    writeFileSync(join(root, 'modules/home/channels/later.ts'), `import { defineChannel } from '@fellowframework/core'\nexport default defineChannel({ name: 'home.later', access: 'public', authorize: () => true })\n`)
    expect(await waitFor(() => routes === 5)).toBe(true)
    expect(await answers('/api/home/ping')).toBe(200)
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

test('fellow dev: a type that a page takes from another file changes, or its file is new, and so do the props in the browser and on the server', async () => {
  const root = join(import.meta.dir, `.tmp-dev-types-${process.pid}`)
  const link = `${root}-link`
  const write = (file: string, text: string) => {
    mkdirSync(join(root, file, '..'), { recursive: true })
    writeFileSync(join(root, file), text)
  }
  let dev: Awaited<ReturnType<typeof startDev>> | undefined
  try {
    write('package.json', JSON.stringify({ name: 'dev-types-test', private: true, type: 'module' }))
    write('tsconfig.json', '{ "compilerOptions": { "paths": { "~/*": ["./*"] } } }')
    mkdirSync(join(root, 'node_modules/@fellowframework'), { recursive: true })
    symlinkSync(join(import.meta.dir, '../../vue'), join(root, 'node_modules/@fellowframework/vue'))
    write('app.ts', `import { defineApp } from '@fellowframework/core'\nexport default defineApp({ ssr: true })\n`)
    write('index.html', '<html><head></head><body><div id="app"></div><script type="module" src="/src/main.ts"></script></body></html>')
    write('src/main.ts', `import { createFellowApp } from '@fellowframework/vue'\nimport { pages } from './fellow.gen'\nvoid createFellowApp({ pages })\n`)
    write('src/fellow.gen.ts', `export const pages = { 'home/Welcome': () => import('../modules/home/pages/Welcome.vue') }\n`)
    write('modules/home/module.ts', `import { defineModule } from '@fellowframework/core'\nexport default defineModule({ id: 'home', name: 'Home', version: '0.1.0', fellow: '>=1.0.0-alpha.0' })\n`)
    write(
      'modules/home/routes/welcome.page.ts',
      `import { definePage, z } from '@fellowframework/core'\nexport default definePage({ id: 'home.welcome', path: '/', component: 'home/Welcome', props: z.object({ first: z.string(), second: z.string() }), access: 'public', tenant: 'none', handler: () => ({ first: 'one', second: 'two' }) })\n`,
    )
    write('modules/home/lib/types.ts', 'export interface Welcome { first: string }\n')
    // What is not a prop stays an attribute, and the element shows it.
    const welcome = (from: string) => write('modules/home/pages/Welcome.vue', `<script setup lang="ts">\nimport type { Welcome } from '${from}'\nconst props = defineProps<Welcome>()\n</script>\n<template><main>{{ Object.keys(props).join('+') }}</main></template>\n`)
    welcome('../lib/types')
    const port = freePort()
    // The project reached through a link: Bun answers with the real place of each file.
    symlinkSync(root, link)
    dev = await startDev(link, { port, hostname: '127.0.0.1', log: () => {} })
    const page = () => fetch(`http://127.0.0.1:${port}/`).then((response) => response.text())
    const component = () => fetch(`http://127.0.0.1:${port}${DEV_PREFIX}/@fs/modules/home/pages/Welcome.vue`)
    const says = async (read: () => Promise<string>, text: string) => {
      for (let i = 0; i < 200; i++) {
        if ((await read()).includes(text)) return true
        await Bun.sleep(50)
      }
      return read()
    }
    expect(await says(page, '>first</main>')).toBe(true)
    expect(await (await component()).text()).not.toContain('second')
    write('modules/home/lib/types.ts', 'export interface Welcome { first: string; second: string }\n')
    const browser = await component()
    expect([browser.status, browser.headers.get('cache-control'), (await browser.text()).includes('second')]).toEqual([200, 'no-store', true])
    expect(await says(page, '>first+second</main>')).toBe(true)
    // A file made while it runs, by the path that the modules of the application use.
    write('modules/home/lib/greeting.ts', 'export interface Welcome { second: string }\n')
    welcome('~/modules/home/lib/greeting')
    expect(await says(page, '>second</main>')).toBe(true)
    expect((await component()).status).toBe(200)
    // A component gives its type to the page, and is not one of the parts of the page.
    const card = (type: string) => write('modules/home/ui/Card.vue', `<script lang="ts">\nexport interface Welcome { ${type} }\n</script>\n<script setup lang="ts">\ndefineProps<Welcome>()\n</script>\n<template><p /></template>\n`)
    card('first: string')
    welcome('../ui/Card.vue')
    expect(await says(page, '>first</main>')).toBe(true)
    card('first: string; second: string')
    expect(await says(page, '>first+second</main>')).toBe(true)
  } finally {
    await dev?.close()
    rmSync(link, { force: true })
    rmSync(root, { recursive: true, force: true })
  }
}, 60_000)

test('fellow dev follows a route while somebody writes it, and the others go on answering', async () => {
  const root = join(import.meta.dir, `.tmp-dev-routes-${process.pid}`)
  const file = (name: string) => join(root, `modules/home/routes/${name}.get.ts`)
  const route = (name: string, fields: Record<string, string | undefined> = {}) =>
    `import { defineRoute, z } from '@fellowframework/core'\nexport default defineRoute({ ${Object.entries({ id: `'home.${name}.get'`, method: "'GET'", path: `'/api/home/${name}'`, access: "'public'", tenant: "'none'", output: 'z.object({ said: z.string() })', handler: `() => ({ said: '${name}' })`, ...fields })
      .flatMap(([field, value]) => (value === undefined ? [] : [`${field}: ${value}`]))
      .join(', ')} } as never)\n`
  mkdirSync(join(root, 'modules/home/routes'), { recursive: true })
  let dev: Awaited<ReturnType<typeof startDev>> | undefined
  try {
    writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'dev-routes-test', private: true, type: 'module' }))
    writeFileSync(join(root, 'modules/home/module.ts'), `import { defineModule } from '@fellowframework/core'\nexport default defineModule({ id: 'home', name: 'Home', version: '0.1.0', fellow: '*' })\n`)
    writeFileSync(file('ping'), route('ping'))
    writeFileSync(file('begun'), route('begun', { handler: undefined }))
    const lines: string[] = []
    const port = freePort()
    // An unfinished route is no reason not to start.
    dev = await startDev(root, { port, hostname: '127.0.0.1', log: (line) => lines.push(line) })
    const status = (path: string) => fetch(`http://127.0.0.1:${port}${path}`).then((response) => response.status, () => 0)
    const until = async (path: string, wanted: number) => {
      let got = 0
      for (let i = 0; i < 60 && got !== wanted; i++) {
        got = await status(path)
        if (got !== wanted) await Bun.sleep(100)
      }
      return got
    }
    /** The lines that begin like this, when the first one is there. */
    const said = async (start: string) => {
      const found = () => lines.filter((line) => line.startsWith(start))
      for (let i = 0; i < 100 && found().length === 0; i++) await Bun.sleep(100)
      return found()
    }
    /** Whatever happens to a route, the other one answers: asked all the time, a server that restarts is away for a moment. */
    let away = 0
    let asking = true
    const asked = (async () => {
      while (asking) {
        const from = performance.now()
        while (asking && (await status('/api/home/ping')) !== 200) await Bun.sleep(20)
        away = Math.max(away, performance.now() - from)
        await Bun.sleep(20)
      }
    })()
    expect(lines.filter((line) => line.includes('not finished'))).toEqual(['modules/home/routes/begun.get.ts is not finished (no `handler`): it answers with an error, and the others go on.'])
    expect(await status('/api/home/begun')).toBe(500)
    writeFileSync(file('begun'), route('begun'))
    expect(await until('/api/home/begun', 200)).toBe(200)
    // A new one: half its text, then without some of its parts, then whole.
    writeFileSync(file('later'), route('later').slice(0, 90))
    expect(await said('the server goes on as it was: Fellow: cannot register routes. FW-LOAD-001 modules/home/routes/later.get.ts')).toHaveLength(1)
    expect(await status('/api/home/ping')).toBe(200)
    writeFileSync(file('later'), route('later', { id: undefined, access: undefined }))
    expect(await said('modules/home/routes/later.get.ts is not finished (no `id`, no `access`)')).toHaveLength(1)
    expect(await until('/api/home/ping', 200)).toBe(200)
    writeFileSync(file('later'), route('later'))
    expect(await until('/api/home/later', 200)).toBe(200)
    // Another address, in a file that was there.
    writeFileSync(file('later'), route('later', { path: "'/api/home/moved'" }))
    expect([await until('/api/home/moved', 200), await until('/api/home/later', 404)]).toEqual([200, 404])
    // Copied from another route first, and changed after: for a moment two routes answer at one address.
    writeFileSync(file('copied'), route('ping'))
    expect(await said('the server goes on as it was: Fellow: cannot register routes. FW-ROUTE')).toHaveLength(1)
    expect(await status('/api/home/ping')).toBe(200)
    writeFileSync(file('copied'), route('copied'))
    expect(await until('/api/home/copied', 200)).toBe(200)
    asking = false
    await asked
    expect(away).toBeLessThan(2500)
  } finally {
    await dev?.close()
    rmSync(root, { recursive: true, force: true })
  }
}, 30_000)

test('fellow dev never runs the application in its own process, and what one file does wrong does not stop it', async () => {
  const root = join(import.meta.dir, `.tmp-dev-apart-${process.pid}`)
  const route = (over = '', top = '') =>
    `import { defineRoute, z } from '@fellowframework/core'\n${top}\nexport default defineRoute({ id: 'home.hello.get', method: 'GET', path: '/api/home/hello', access: 'public', tenant: 'none', output: z.object({ said: z.string() }), handler: () => ({ said: 'hello' }), ${over} })\n`
  const save = (name: string, text: string) => writeFileSync(join(root, 'modules/home', name), text)
  mkdirSync(join(root, 'modules/home/routes'), { recursive: true })
  let dev: Awaited<ReturnType<typeof startDev>> | undefined
  try {
    writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'dev-apart-test', private: true, type: 'module' }))
    save('module.ts', `import { defineModule } from '@fellowframework/core'\nexport default defineModule({ id: 'home', name: 'Home', version: '0.1.0', fellow: '*' })\n`)
    save('routes/ping.get.ts', route("id: 'home.ping.get', path: '/api/home/ping'"))
    save('paths.ts', "export const first = '/api/home/first'\n")
    save('routes/hello.get.ts', route('path: first', "import { first } from '../paths'"))
    const lines: string[] = []
    const port = freePort()
    dev = await startDev(root, { port, hostname: '127.0.0.1', log: (line) => lines.push(line) })
    const status = (path: string) => fetch(`http://127.0.0.1:${port}/api/home/${path}`).then((response) => response.status, () => 0)
    const until = async (path: string, wanted: number) => {
      let got = 0
      for (let i = 0; i < 60 && got !== wanted; i++) {
        got = await status(path)
        if (got !== wanted) await Bun.sleep(100)
      }
      return got
    }
    expect(await status('first')).toBe(200)
    // The route is saved with what another file has only now.
    save('paths.ts', "export const first = '/api/home/first'\nexport const second = '/api/home/second'\n")
    save('routes/hello.get.ts', route('path: second', "import { second } from '../paths'"))
    expect([await until('second', 200), await until('first', 404)]).toEqual([200, 404])
    // A file that a new route imports fails, and is mended without the route being saved again.
    save('other.ts', "export const third: string = (undefined as never as { path: string }).path\n")
    save('routes/third.get.ts', route("id: 'home.third.get', path: third", "import { third } from '../other'"))
    await Bun.sleep(600)
    save('other.ts', "export const third = '/api/home/third'\n")
    expect(await until('third', 200)).toBe(200)
    // An address the router refuses, while somebody types it.
    save('routes/hello.get.ts', route("path: '/api/home/:'"))
    for (let i = 0; i < 50 && !lines.some((line) => line.includes('FW-ROUTE-019')); i++) await Bun.sleep(100)
    expect(lines.filter((line) => line.includes('FW-ROUTE-019'))).toEqual([expect.stringMatching(/^the server goes on as it was: .+hello\.get\.ts:\d+ The server does not take the address `\/api\/home\/:`: invalid param name/)])
    expect(await status('ping')).toBe(200)
    save('routes/hello.get.ts', route("path: '/api/home/typed'"))
    expect(await until('typed', 200)).toBe(200)
    // A file that waits for what does not come, and then no longer does. What runs in this process and not in the server's thread is `fellow dev`.
    const ran = `import { appendFileSync } from 'node:fs'\nimport { isMainThread } from 'node:worker_threads'\nappendFileSync('${join(root, 'ran.txt')}', process.pid + ' ' + isMainThread + '\\n')\n`
    save('routes/hello.get.ts', route("path: '/api/home/waits'", `${ran}await new Promise(() => {})`))
    await Bun.sleep(600)
    save('routes/hello.get.ts', route("path: '/api/home/done'", ran))
    expect(await until('done', 200)).toBe(200)
    const where = new Set(readFileSync(join(root, 'ran.txt'), 'utf8').trim().split('\n'))
    expect(where.has(`${process.pid} false`)).toBe(true)
    expect(where.has(`${process.pid} true`)).toBe(false)
    // A whole module that comes, and goes: a folder that moves says nothing of its files.
    const parked = join(root, 'parked')
    mkdirSync(join(parked, 'routes'), { recursive: true })
    writeFileSync(join(parked, 'module.ts'), `import { defineModule } from '@fellowframework/core'\nexport default defineModule({ id: 'zone', name: 'Zone', version: '0.1.0', fellow: '*' })\n`)
    writeFileSync(join(parked, 'routes/a.get.ts'), route("id: 'zone.a.get', path: '/api/home/zone'"))
    renameSync(parked, join(root, 'modules/zone'))
    expect(await until('zone', 200)).toBe(200)
    renameSync(join(root, 'modules/zone'), parked)
    expect(await until('zone', 404)).toBe(404)
    // It ends while a file is being read that does not let itself be read.
    save('routes/hello.get.ts', route('', 'await new Promise(() => {})'))
    await Bun.sleep(400)
    const asked = performance.now()
    await dev.close()
    dev = undefined
    expect(performance.now() - asked).toBeLessThan(3000)
  } finally {
    await dev?.close()
    rmSync(root, { recursive: true, force: true })
  }
}, 40_000)

test('the production server outlasts Bun\'s idle limit when asked, and on SIGTERM ends streams and finishes requests', async () => {
  const root = join(import.meta.dir, `.tmp-shutdown-${process.pid}`)
  mkdirSync(join(root, 'modules/slow/routes'), { recursive: true })
  mkdirSync(join(root, 'modules/slow/channels'), { recursive: true })
  let server: ReturnType<typeof Bun.spawn> | undefined
  try {
    writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'shutdown-test', private: true, type: 'module' }))
    writeFileSync(join(root, 'app.ts'), `import { defineApp } from '@fellowframework/core'\nexport default defineApp({ server: { idleTimeout: 30 } })\n`)
    writeFileSync(join(root, 'modules/slow/module.ts'), `import { defineModule } from '@fellowframework/core'\nexport default defineModule({ id: 'slow', name: 'Slow', version: '0.1.0', fellow: '>=1.0.0-alpha.0' })\n`)
    writeFileSync(join(root, 'modules/slow/channels/live.ts'), `import { defineChannel } from '@fellowframework/core'\nexport default defineChannel({ name: 'slow.live', access: 'public', authorize: () => true })\n`)
    writeFileSync(
      join(root, 'modules/slow/routes/wait.get.ts'),
      `import { defineRoute, z } from '@fellowframework/core'\nexport default defineRoute({\n  id: 'slow.wait',\n  method: 'GET',\n  path: '/api/wait',\n  access: 'public',\n  tenant: 'none',\n  output: z.object({ ok: z.boolean() }),\n  handler: async () => (await Bun.sleep(13_000), { ok: true }),\n})\n`,
    )
    await buildApp(root, { logLevel: 0 })
    const port = freePort()
    // srvx leaves graceful shutdown off when CI or TEST is set, which a deployed server does not have.
    const { CI: _ci, TEST: _test, ...env } = process.env
    server = Bun.spawn(['bun', '.output/server/index.mjs'], { cwd: root, stdout: 'ignore', stderr: 'ignore', env: { ...env, PORT: String(port), SERVER_SHUTDOWN_TIMEOUT: '20', FELLOW_NO_LOG: '1' } })
    const base = `http://127.0.0.1:${port}`
    for (let i = 0; i < 100; i++) {
      if (await fetch(`${base}/__fellow/health`).then((r) => r.ok, () => false)) break
      await Bun.sleep(50)
    }
    const slow = fetch(`${base}/api/wait`)
    const stream = (await fetch(`${base}/__fellow/events?channel=slow.live`)).body!.getReader()
    await stream.read()
    server.kill('SIGTERM')
    const signalled = performance.now()
    while (!(await stream.read()).done);
    expect(performance.now() - signalled).toBeLessThan(3_000)
    const response = await slow
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ ok: true })
    const answered = performance.now()
    expect(await server.exited).toBe(0)
    // With nothing left to wait for, it ends: a timer that nobody cleared would hold it.
    expect(performance.now() - answered).toBeLessThan(900)
  } finally {
    server?.kill('SIGKILL')
    rmSync(root, { recursive: true, force: true })
  }
}, 60_000)

test('fellow dev cuts idle requests where production does: the literal server.idleTimeout of app.ts, or Bun\'s default', () => {
  const root = join(import.meta.dir, `.tmp-dev-idle-${process.pid}`)
  mkdirSync(root, { recursive: true })
  const limit = (options: string) => (writeFileSync(join(root, 'app.ts'), `export default defineApp(${options})\n`), devIdleTimeout(root))
  try {
    expect(devIdleTimeout(root)).toBeUndefined()
    expect(limit('{}')).toBeUndefined()
    expect(limit('{ server: { idleTimeout: 60 } }')).toBe(60)
    expect(limit('{ server: { idleTimeout: 0 } }')).toBe(0)
    expect(limit('{ server: { idleTimeout: LIMIT } }')).toBe(0)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
