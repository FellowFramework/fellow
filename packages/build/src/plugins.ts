import type { BunPlugin } from 'bun'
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

/** Vue SFCs for the browser bundle; their styles join Bun's CSS pipeline as virtual CSS modules. */
export function vuePlugin(options: { production: boolean }): BunPlugin {
  return {
    name: 'fellow:vue',
    setup(build) {
      const styles = new Map<string, string>()
      build.onLoad({ filter: /\.vue$/ }, async ({ path }) => {
        const { code, css } = compileSfc(path, await Bun.file(path).text(), { production: options.production })
        if (!css) return { contents: code, loader: 'js' }
        styles.set(path, css)
        return { contents: `import ${JSON.stringify(`${path}?fellow-style.css`)}\n${code}`, loader: 'js' }
      })
      build.onResolve({ filter: /\?fellow-style\.css$/ }, ({ path }) => ({ path, namespace: 'fellow-style' }))
      build.onLoad({ filter: /.*/, namespace: 'fellow-style' }, ({ path }) => ({ contents: styles.get(path.replace(/\?fellow-style\.css$/, '')) ?? '', loader: 'css' }))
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
