import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Diagnostic } from '@fellowframework/core'
import { hasSsrEnabled } from '@fellowframework/core/nitro'
import type { Project } from '@fellowframework/core/project'

/**
 * Vue components that the build would refuse. The type checker reads them through a mapper, which forgives what is not a type:
 * a tag left open, a `v-else` on its own, an `export` in the script.
 */
export async function refusedComponents(root: string, project?: Project): Promise<Diagnostic[]> {
  const files = ['modules', 'src']
    .filter((dir) => existsSync(join(root, dir)))
    .flatMap((dir) => [...new Bun.Glob(`${dir}/**/*.vue`).scanSync({ cwd: root })])
    .filter((file) => !file.includes('node_modules/'))
    .sort()
  if (files.length === 0) return []
  // The build of the application, which is what will read them. Without it there is no build either, and `fellow doctor` says so.
  const vue = await import('@fellowframework/build/vue').catch(() => null)
  if (!vue) return []
  const ssr = hasSsrEnabled(root, project)
  return files.flatMap((file) => {
    const refused = vue.whyRefused(join(root, file), readFileSync(join(root, file), 'utf8'), ssr)
    return refused
      ? {
          id: 'FW-PAGE-005',
          severity: 'warning' as const,
          rule: 'component-compiles',
          file,
          ...(refused.line && { line: refused.line }),
          message: `The build refuses this component: ${refused.message.replaceAll(`${root}/`, '')}`,
          suggestion: 'Fix it: `fellow build` ends here. For the types that `defineProps` may take, see `fellow docs vue`.',
        }
      : []
  })
}
