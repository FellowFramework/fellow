import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { aliasPlugin, fontFilePlugin, publicUrlPlugin, sassPlugin, vuePlugin } from './plugins'
import { SHELL_FILE, readTemplate, renderShell } from './shell'

export type ClientSourcemap = 'none' | 'linked' | 'external' | 'inline'

export interface ClientManifest {
  entry: string
  css: string[]
  chunks: string[]
  bytes: Record<string, number>
}

export const PUBLIC_BASE = '/_fellow/'
export const CLIENT_MANIFEST = '.fellow/client.json'

export const vueDefines = (production: boolean) => ({
  'process.env.NODE_ENV': JSON.stringify(production ? 'production' : 'development'),
  __VUE_OPTIONS_API__: 'true',
  __VUE_PROD_DEVTOOLS__: 'false',
  __VUE_PROD_HYDRATION_MISMATCH_DETAILS__: 'false',
})

/**
 * Production client build with Bun.build: the entry named in index.html, Vue SFCs, CSS and Sass, assets.
 * Writes public/_fellow/ (served by Nitro as public assets), .fellow/client.json and the page shell.
 * Production builds omit source maps by default (`sourcemap: 'none'`) so client source code is never published accidentally.
 */
export async function buildClient(root: string, options: { production?: boolean; sourcemap?: ClientSourcemap } = {}): Promise<{ manifest: ClientManifest; ms: number }> {
  const production = options.production ?? true
  const sourcemap = options.sourcemap ?? (production ? 'none' : 'inline')
  const started = performance.now()
  const { html, entry } = readTemplate(root)
  const publicDir = join(root, 'public')
  const outdir = join(publicDir, '_fellow')
  rmSync(outdir, { recursive: true, force: true })
  mkdirSync(outdir, { recursive: true })
  const result = await Bun.build({
    entrypoints: [entry],
    outdir,
    target: 'browser',
    format: 'esm',
    splitting: true,
    minify: production,
    sourcemap,
    publicPath: PUBLIC_BASE,
    naming: { entry: '[name]-[hash].[ext]', chunk: 'chunk-[hash].[ext]', asset: 'assets/[name]-[hash].[ext]' },
    // Bun 1.5 readiness: never rely on Bun.build defaults for JSX mode or NODE_ENV (both are proposed to change).
    jsx: { development: !production },
    define: vueDefines(production),
    plugins: [publicUrlPlugin(), fontFilePlugin(root, outdir, PUBLIC_BASE), aliasPlugin(root), vuePlugin({ production }), sassPlugin()],
    // Report the failure ourselves: the thrown AggregateError says only "Bundle failed", without file or reason.
    throw: false,
  } as Parameters<typeof Bun.build>[0])
  if (!result.success) throw new AggregateError(result.logs, `client build failed:\n${formatBuildLogs(root, result.logs)}`)
  const url = (path: string) => `/${relative(publicDir, path).split('\\').join('/')}`
  const outputs = result.outputs.filter((output) => !output.path.endsWith('.map'))
  const manifest: ClientManifest = {
    entry: url(outputs.find((output) => output.kind === 'entry-point')!.path),
    css: outputs.filter((output) => output.path.endsWith('.css')).map((output) => url(output.path)),
    chunks: outputs.filter((output) => output.kind === 'chunk').map((output) => url(output.path)),
    bytes: Object.fromEntries(outputs.map((output) => [url(output.path), output.size])),
  }
  writeFile(join(root, CLIENT_MANIFEST), `${JSON.stringify(manifest, null, 2)}\n`)
  writeFile(join(root, SHELL_FILE), renderShell(html, { styles: manifest.css, scripts: [manifest.entry] }))
  return { manifest, ms: Math.round(performance.now() - started) }
}

/** Build errors as `file:line:column: message`, with the source line, relative to the project. */
export function formatBuildLogs(root: string, logs: readonly (BuildMessage | ResolveMessage)[]): string {
  return logs
    .filter((log) => log.level === 'error')
    .map((log) => {
      const position = log.position
      const where = position?.file ? `${relative(root, position.file) || position.file}:${position.line}:${position.column}: ` : ''
      const source = position?.lineText ? `\n    ${position.lineText.trim()}` : ''
      return `${where}${log.message}${source}`
    })
    .join('\n')
}

export function writeFile(file: string, content: string): void {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, content)
}
