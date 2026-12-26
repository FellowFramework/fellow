import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { compileScript, compileStyle, compileTemplate, invalidateTypeCache, parse, registerTS, type CompilerError } from 'vue/compiler-sfc'

const transpiler = new Bun.Transpiler({ loader: 'ts' })
// Tags of custom elements (<fellow-ask> from @fellowframework/ask) are left to the browser, not resolved as Vue components.
const CUSTOM_ELEMENTS = { isCustomElement: (tag: string) => tag.startsWith('fellow-') }
const hash = (text: string) => new Bun.CryptoHasher('sha256').update(text).digest('hex').slice(0, 8)

/** Files whose types the compiler read, since the last component. */
const read = new Set<string>()
/** The same, of every component so far. An import of a type leaves no trace in the compiled code, so no module graph has them. */
export const typeFiles = new Set<string>()
const files = {
  fileExists: (path: string) => statSync(path, { throwIfNoEntry: false })?.isFile() ?? false,
  readFile(path: string) {
    read.add(path)
    return readFileSync(path, 'utf8')
  },
  realpath: (path: string) => realpathSync(path),
}

/** Bun does not see a file made after it first looked in a folder, when the name goes through `paths` of tsconfig.json. As a path, it does. */
function resolved(source: string, dir: string): string | undefined {
  try {
    return Bun.resolveSync(source, dir)
  } catch {
    let root = dir
    while (root !== dirname(root) && !existsSync(join(root, 'tsconfig.json'))) root = dirname(root)
    try {
      return source.startsWith('~/') ? Bun.resolveSync(`./${source.slice(2)}`, root) : undefined
    } catch {
      return undefined
    }
  }
}

/** The `types` of an entry of `exports`: they may be inside `import`, and `import` inside them. */
function typesOf(entry: unknown, inside = false): string | undefined {
  if (typeof entry === 'string') return inside ? entry : undefined
  if (!entry || typeof entry !== 'object') return undefined
  const { types, ...others } = entry as Record<string, unknown>
  return typesOf(types, true) ?? Object.values(others).map((other) => typesOf(other, inside)).find(Boolean)
}

/** Where a package says that its types are: `vue` has them in another folder than its JavaScript. */
function declared(source: string, path: string): string | undefined {
  const name = /^(?:@[^/]+\/)?[^/]+/.exec(source)?.[0]
  for (let dir = dirname(path); name && dir !== dirname(dir); dir = dirname(dir)) {
    const file = join(dir, 'package.json')
    if (!existsSync(file)) continue
    const said = JSON.parse(readFileSync(file, 'utf8')) as { name?: string; types?: string; typings?: string; exports?: Record<string, unknown> }
    if (said.name !== name) continue
    const { exports } = said
    // `exports` with a single entry may leave out that it is `.`.
    const main = typeof exports === 'object' && !('.' in exports) ? exports : exports?.['.']
    const types = source === name ? (typesOf(main) ?? said.types ?? said.typings) : typesOf(exports?.[`.${source.slice(name.length)}`])
    return types && join(dir, types)
  }
}

/** Where an import leads, with the declarations of a package that is JavaScript. */
function whereTypesAre(source: string, from: string): string | undefined {
  const path = resolved(source, dirname(from))
  if (!path || !/\.[cm]?jsx?$/.test(path)) return path
  const beside = path.replace(/\.([cm]?)jsx?$/, '.d.$1ts')
  return existsSync(beside) ? beside : (declared(source, path) ?? path)
}

/**
 * The props of a page may have a type of another file. The compiler of Vue reads that file by itself, and asks TypeScript only
 * where an import that is not a path leads (`~/modules/…`, a package). TypeScript 7 has no such function, and Bun knows the same paths.
 */
const paths = {
  sys: files,
  findConfigFile: () => undefined,
  resolveModuleName: (source: string, from: string) => {
    const path = whereTypesAre(source, from)
    return { resolvedModule: path && { resolvedFileName: path } }
  },
}
registerTS(() => paths as never)

/** `compileScript` keeps what it read of other files, also when it refuses the component. The dev server lives long, and those files change, except the ones of a package. */
function compileScriptFresh(...args: Parameters<typeof compileScript>): ReturnType<typeof compileScript> {
  try {
    return compileScript(...args)
  } finally {
    for (const file of read) {
      if (file.includes('/node_modules/')) continue
      invalidateTypeCache(file)
      typeFiles.add(file)
    }
    read.clear()
  }
}

export interface CompiledSfc {
  /** JavaScript module exporting the component. */
  code: string
  /** CSS of the <style> blocks, scoped selectors rewritten. */
  css: string
  /** Stable component id (scope id and HMR id). */
  id: string
  /** Hash of the script blocks: unchanged means a template-only edit. */
  scriptHash: string
}

export interface CompileOptions {
  /** Server renderer output instead of browser output. */
  ssr?: boolean
  production?: boolean
  /**
   * Development browser output for hot updates: the template is compiled apart (`render` assigned to the
   * component) so a template-only edit re-renders in place, and the module registers itself with
   * `__fellowHot.vue(component, id, scriptHash)`, which the dev module server provides.
   */
  hmr?: boolean
}

/** What the compiler found, as one error with the line of the first. */
function refusal(filename: string, errors: (string | Error)[], line = (errors[0] as CompilerError).loc?.start.line): Error {
  const message = errors.map((error) => (typeof error === 'string' ? error : error.message)).join('; ')
  return Object.assign(new Error(`${filename}${line ? `:${line}` : ''}: ${message}`), { refused: { message, line } })
}

/** What is wrong in a `<style>`, and its line in the component: who reads the style counts from where it begins, PostCSS from 1 and Sass from 0. */
function ofStyle(error: Error, begins: number): [string[], number | undefined] {
  const { name, line, reason, span } = error as Error & { line?: number; reason?: string; span?: { start: { line: number } } }
  // Every error of Bun has a `line`: where it was thrown.
  const at = name === 'CssSyntaxError' ? line : span && span.start.line + 1
  return [[reason ?? error.message], at && begins + at - 1]
}

/**
 * Compiles a Vue single-file component with the official compiler (`vue/compiler-sfc`), on Bun.
 * TypeScript in `<script lang="ts">` is stripped with Bun's transpiler. `<style lang="scss">` needs `sass`.
 */
export function compileSfc(filename: string, source: string, options: CompileOptions = {}): CompiledSfc {
  const { descriptor, errors } = parse(source, { filename })
  if (errors.length) throw refusal(filename, errors)
  const id = hash(filename)
  const scoped = descriptor.styles.some((style) => style.scoped)
  const scopeId = scoped ? `data-v-${id}` : undefined
  const scriptHash = hash(`${descriptor.script?.content ?? ''}\0${descriptor.scriptSetup?.content ?? ''}`)
  const isProd = !!options.production
  const hasScript = !!(descriptor.script || descriptor.scriptSetup)
  const vapor =
    (descriptor.scriptSetup?.attrs.vapor !== undefined && descriptor.scriptSetup.attrs.vapor !== 'false') ||
    (descriptor.template?.attrs.vapor !== undefined && descriptor.template.attrs.vapor !== 'false')
  let code: string
  if (descriptor.scriptSetup && (vapor || options.ssr || !options.hmr)) {
    const script = compileScriptFresh(descriptor, {
      id, inlineTemplate: true, isProd, genDefaultAs: '__sfc__',
      templateOptions: { ssr: !!options.ssr, ...(vapor ? { vapor: true } : {}), compilerOptions: { ...CUSTOM_ELEMENTS, scopeId } } as Parameters<typeof compileScript>[1]['templateOptions'],
    })
    code = script.content
  } else {
    // Only `<script setup>` takes the template inside it. The one of any other component is a function of its own, and so is the
    // one that the dev server changes in place.
    const script = hasScript ? compileScriptFresh(descriptor, { id, inlineTemplate: false, isProd, genDefaultAs: '__sfc__' }) : null
    code = script?.content ?? 'const __sfc__ = {}'
    if (descriptor.template) {
      const template = compileTemplate({
        id, filename, source: descriptor.template.content, inMap: descriptor.template.map, scoped, isProd, ssr: !!options.ssr, ssrCssVars: descriptor.cssVars,
        ...(vapor ? { vapor: true } : {}),
        compilerOptions: { ...CUSTOM_ELEMENTS, scopeId, bindingMetadata: script?.bindings, expressionPlugins: script?.lang === 'ts' ? ['typescript'] : [] },
      } as Parameters<typeof compileTemplate>[0])
      if (template.errors.length) throw refusal(filename, template.errors)
      // Its own name: a component may have a `render` of its own.
      code += `\n${template.code.replace(/export function (?:ssrRender|render)/, 'function __sfc_render')}\n__sfc__.${options.ssr ? 'ssrRender' : 'render'} = __sfc_render`
    }
  }
  code += '\n'
  if (vapor) code += `__sfc__.__vapor = true\n`
  if (scoped) code += `__sfc__.__scopeId = '${scopeId}'\n`
  if (!isProd) code += `__sfc__.__file = ${JSON.stringify(filename)}\n`
  if (options.hmr && !options.ssr) code += `__sfc__.__hmrId = '${id}'\n__fellowHot.vue(__sfc__, '${id}', '${scriptHash}')\n`
  code += 'export default __sfc__\n'
  const css = descriptor.styles
    .map((style) => {
      const result = compileStyle({
        id: `data-v-${id}`, filename, source: style.content, scoped: style.scoped, isProd,
        preprocessLang: style.lang as 'scss' | 'sass' | undefined,
      })
      if (result.errors.length) throw refusal(filename, ...ofStyle(result.errors[0]!, style.loc.start.line))
      return result.code
    })
    .join('\n')
  return { code: transpiler.transformSync(code), css, id, scriptHash }
}

/** The line of the code that the compiler shows around an error: numbered lines, with a mark under what is wrong. It may begin at the end of the line before. */
function markedLine(frame: string): number | undefined {
  const lines = frame.split('\n')
  const marked = lines.flatMap((code, index) => {
    const [, number] = /^(\d+) *\|/.exec(code) ?? []
    const mark = /^ +\| +\^/.test(lines[index + 1] ?? '') ? lines[index + 1]!.indexOf('^') : -1
    return number && mark >= 0 ? { line: Number(number), onText: mark < code.length } : []
  })
  return (marked.find(({ onText }) => onText) ?? marked[0])?.line
}

/** Why the build would refuse a component, and on which line, in the words of the compiler. Null when it compiles, for the browser and, with `ssr`, for the server. For `fellow check`: *Preview*. */
export function whyRefused(filename: string, source: string, ssr = false): { message: string; line?: number } | null {
  try {
    compileSfc(filename, source, { production: true })
    if (ssr) compileSfc(filename, source, { production: true, ssr: true })
    return null
  } catch (cause) {
    const { refused } = cause as { refused?: { message: string; line?: number } }
    const text = refused?.message ?? String((cause as Error).message ?? cause)
    // At the end, after a blank line, come the file and its code. The file may be another one: the one of a type.
    const [, file = filename, frame = ''] = /\n\n(\S[^\n]*)\n(\d+ *\|[\s\S]*)$/.exec(text) ?? []
    const marked = markedLine(frame)
    const line = refused?.line ?? (file === filename ? marked : undefined)
    const message = text.split('\n')[0]!.replace(/^\[@?vue\/compiler-sfc\] /, '')
    return { message: file === filename ? message : `${message} (${file}${marked ? `:${marked}` : ''})`, ...(line && { line }) }
  }
}
