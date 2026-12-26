import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { FellowError } from '../errors'
import { loadModuleListeners } from '../event'
import { bootApp, registerApp, resetApp } from '../registry'
import { loadProject, type Project } from './discovery'

/**
 * Boots an application outside the HTTP server (workers, schedulers, CLI operations):
 * registers manifests, imports listeners, jobs, workflows, schedules and channels with their
 * module recorded, then runs `app.ts`. Refuses to boot a project with load errors.
 */
export async function bootProject(root?: string): Promise<Project> {
  const project = await loadProject(root)
  const errors = project.diagnostics.filter((diagnostic) => diagnostic.severity === 'error')
  if (errors.length > 0) throw new FellowError('project.invalid', 'Project failed to load. Run `fellow check`.', { details: errors })
  resetApp()
  registerApp({ modules: project.modules.flatMap((module) => (module.manifest ? [module.manifest] : [])) })
  for (const module of project.modules) {
    await loadModuleListeners(module.id, async () => {
      for (const file of module.runtime) await import(pathToFileURL(join(project.root, file)).href)
    })
  }
  const appFile = join(project.root, 'app.ts')
  if (existsSync(appFile)) {
    const setup = (await import(pathToFileURL(appFile).href)).default
    if (!setup || typeof setup !== 'object') throw new FellowError('project.invalid', 'app.ts must default-export defineApp({...}).')
    await bootApp(setup)
  }
  return project
}
