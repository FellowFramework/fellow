import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

let known: Record<string, () => Promise<unknown>> = {}

/**
 * The files of the application by their absolute path, each with an import that a compiler can read. Code that was compiled
 * ahead of time loads no file by a path that is only known when it runs: `fellow test --aot` writes this list.
 */
export function setFiles(files: Record<string, () => Promise<unknown>>): void {
  known = files
}

export const loadPath = (path: string): Promise<{ default?: unknown }> => (known[path]?.() ?? import(pathToFileURL(path).href)) as Promise<{ default?: unknown }>

/** A file of the application. */
export const loadFile = (root: string, file: string): Promise<{ default?: unknown }> => loadPath(join(root, file))
