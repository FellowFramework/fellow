import type { BunPlugin } from 'bun'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, dirname, extname, join } from 'node:path'
import { compileSfc } from './vue'

/** `~/x` resolves to `<root>/x`, the alias Fellow applications use in modules and pages. */
export function aliasPlugin(root: string): BunPlugin {
  return {
    name: 'fellow:alias',
    setup(build) {
      build.onResolve({ filter: /^~\// }, (args) => ({ path: Bun.resolveSync(`./${args.path.slice(2)}`, root) }))
    },
  }
}

/** Vue SFCs for browser or SSR bundles; browser styles join Bun's CSS pipeline as virtual CSS modules. */
export function vuePlugin(options: { production: boolean; ssr?: boolean }): BunPlugin {
  return {
    name: 'fellow:vue',
    setup(build) {
      const styles = new Map<string, string>()
      build.onLoad({ filter: /\.vue$/ }, async ({ path }) => {
        const { code, css } = compileSfc(path, await Bun.file(path).text(), { production: options.production, ssr: options.ssr })
        if (!css || options.ssr) return { contents: code, loader: 'js' }
        styles.set(path, css)
        return { contents: `import ${JSON.stringify(`${path}?fellow-style.css`)}\n${code}`, loader: 'js' }
      })
      build.onResolve({ filter: /\?fellow-style\.css$/ }, ({ path }) => ({ path, namespace: 'fellow-style' }))
      build.onLoad({ filter: /.*/, namespace: 'fellow-style' }, ({ path }) => ({ contents: styles.get(path.replace(/\?fellow-style\.css$/, '')) ?? '', loader: 'css' }))
    },
  }
}

/**
 * Root-relative URLs in stylesheets (`url("/fonts/x.woff2")`, `@import "/theme.css"`) name files in `public/`, served
 * at the site root: kept as written, as the dev server serves them, instead of being resolved as files on disk.
 */
export function publicUrlPlugin(): BunPlugin {
  return {
    name: 'fellow:public-url',
    setup(build) {
      build.onResolve({ filter: /^\/(?!\/)/ }, ({ path, importer }) =>
        /\.(?:css|s[ac]ss)$/.test(importer) ? { path, external: true } : undefined,
      )
    },
  }
}

const FONT_URL = /\.(?:woff2?|ttf|otf|eot)(?:[?#].*)?$/i

/**
 * Fonts named by `url()` in stylesheets become files of their own, `assets/<name>-<hash>.<ext>` under `outdir`
 * (served at `publicBase`), instead of the `data:` URLs Bun inlines small assets as. An inlined font is downloaded
 * with the stylesheet even when `unicode-range` or a format the browser prefers means it would never be fetched,
 * and it makes the render-blocking stylesheet larger.
 */
export function fontFilePlugin(root: string, outdir: string, publicBase: string): BunPlugin {
  return {
    name: 'fellow:font-file',
    setup(build) {
      build.onResolve({ filter: FONT_URL }, ({ path, importer }) => {
        // Only `url()` in stylesheets (a Vue SFC `<style>` arrives as `X.vue?fellow-style.css`): a font imported from
        // a script keeps Bun's file loader.
        if (!/\.(?:css|s[ac]ss)$/.test(importer) || /^(?:[a-z][a-z0-9+.-]*:|\/)/i.test(path)) return undefined
        const stylesheet = importer.replace(/\?fellow-style\.css$/, '')
        const [, specifier = path, suffix = ''] = /^([^?#]*)(.*)$/.exec(path) ?? []
        let file: string
        try {
          // In CSS, `url(fonts/x.woff2)` is relative to the stylesheet, like `url(./fonts/x.woff2)`.
          file = specifier.startsWith('~/')
            ? Bun.resolveSync(`./${specifier.slice(2)}`, root)
            : Bun.resolveSync(specifier.startsWith('.') ? specifier : `./${specifier}`, dirname(stylesheet))
        } catch {
          return undefined // Bun reports the missing file with its position
        }
        const bytes = readFileSync(file)
        const ext = extname(file)
        const name = `${basename(file, ext)}-${Bun.hash(bytes).toString(36).slice(0, 8)}${ext}`
        mkdirSync(join(outdir, 'assets'), { recursive: true })
        writeFileSync(join(outdir, 'assets', name), bytes)
        return { path: `${publicBase}assets/${name}${suffix}`, external: true }
      })
    },
  }
}

/** Stubs stylesheet imports inside SSR server bundles (styles are already served from the browser bundle). */
export function cssStubPlugin(): BunPlugin {
  return {
    name: 'fellow:css-stub',
    setup(build) {
      build.onLoad({ filter: /\.(css|s[ac]ss)$/ }, () => ({ contents: 'export default {}', loader: 'js' }))
    },
  }
}

/** Sass files compiled with the pure-JS `sass` package (optional peer dependency). */
export function sassPlugin(): BunPlugin {
  return {
    name: 'fellow:sass',
    setup(build) {
      build.onLoad({ filter: /\.s[ac]ss$/ }, async ({ path }) => ({ contents: await compileSass(path), loader: 'css' }))
    },
  }
}

export async function compileSass(path: string): Promise<string> {
  // `sass` is an optional peer dependency: typed locally so the package type-checks without it installed.
  let sass: { compile(path: string, options: { style: 'expanded' }): { css: string } }
  try {
    const specifier = 'sass'
    sass = await import(specifier)
  } catch {
    throw new Error(`${path}: Sass files need the "sass" package. Run \`bun add -d sass\`.`)
  }
  return sass.compile(path, { style: 'expanded' }).css
}
