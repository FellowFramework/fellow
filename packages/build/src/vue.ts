import { compileScript, compileStyle, compileTemplate, parse } from 'vue/compiler-sfc'

const transpiler = new Bun.Transpiler({ loader: 'ts' })
// Tags of custom elements (<fellow-ask> from @fellowframework/ask) are left to the browser, not resolved as Vue components.
const CUSTOM_ELEMENTS = { isCustomElement: (tag: string) => tag.startsWith('fellow-') }
const hash = (text: string) => new Bun.CryptoHasher('sha256').update(text).digest('hex').slice(0, 8)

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

/**
 * Compiles a Vue single-file component with the official compiler (`vue/compiler-sfc`), on Bun.
 * TypeScript in `<script lang="ts">` is stripped with Bun's transpiler. `<style lang="scss">` needs `sass`.
 */
export function compileSfc(filename: string, source: string, options: CompileOptions = {}): CompiledSfc {
  const { descriptor, errors } = parse(source, { filename })
  if (errors.length) throw new Error(`${filename}: ${errors.map((error) => error.message).join('; ')}`)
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
  if (options.hmr && !options.ssr && !(hasScript && vapor)) {
    const script = hasScript ? compileScript(descriptor, { id, inlineTemplate: false, isProd }) : null
    code = script ? script.content.replace(/export default\s*/, 'const __sfc__ = ') : 'const __sfc__ = {}'
    if (descriptor.template) {
      const template = compileTemplate({
        id, filename, source: descriptor.template.content, scoped, isProd, ssr: false,
        ...(vapor ? { vapor: true } : {}),
        compilerOptions: { ...CUSTOM_ELEMENTS, scopeId, bindingMetadata: script?.bindings, expressionPlugins: script?.lang === 'ts' ? ['typescript'] : [] },
      } as Parameters<typeof compileTemplate>[0])
      if (template.errors.length) throw new Error(`${filename}: ${template.errors.map(String).join('; ')}`)
      code += `\n${template.code.replace(/export function (ssrRender|render)/, 'function render')}\n__sfc__.render = render`
    }
  } else if (hasScript) {
    const script = compileScript(descriptor, {
      id, inlineTemplate: true, isProd,
      templateOptions: { ssr: !!options.ssr, ssrCssVars: [], ...(vapor ? { vapor: true } : {}), compilerOptions: { ...CUSTOM_ELEMENTS, scopeId } } as Parameters<typeof compileScript>[1]['templateOptions'],
    })
    code = script.content.replace(/export default\s*/, 'const __sfc__ = ')
  } else {
    code = 'const __sfc__ = {}'
    if (descriptor.template) {
      const template = compileTemplate({
        id, filename, source: descriptor.template.content, scoped, isProd, ssr: !!options.ssr,
        ...(vapor ? { vapor: true } : {}),
        compilerOptions: { ...CUSTOM_ELEMENTS, scopeId },
      } as Parameters<typeof compileTemplate>[0])
      code += `\n${template.code.replace(/export function (ssrRender|render)/, 'function render')}\n__sfc__.${options.ssr ? 'ssrRender' : 'render'} = render`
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
      if (result.errors.length) throw new Error(`${filename}: ${result.errors.map((error) => error.message).join('; ')}`)
      return result.code
    })
    .join('\n')
  return { code: transpiler.transformSync(code), css, id, scriptHash }
}
