import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { FellowError, type Diagnostic } from '@fellowframework/core'
import type { PlannedFile } from '../plan'
import type { FixOutcome } from './fix'
import { mentions, openLanguageServer, type Edited } from './language-server'
import { hasTypeApi, installedVersion, NO_NAME, openTypes } from './types'

/** The files as they are with the new name, what it breaks that was right before, and where the old one is still written as text. */
export async function planRename(root: string, file: string, symbol: string, to: string): Promise<{ files: Edited[]; broken: Diagnostic[]; left: { file: string; line: number }[] }> {
  const server = await openLanguageServer(root)
  let files: Edited[]
  try {
    files = await server.rename(file, symbol, to)
  } finally {
    server.close()
  }
  const outside = files.find((edited) => edited.file.startsWith('../') || edited.file.includes('node_modules/'))
  if (outside) throw new FellowError('rename.outside', `${symbol} is also used in ${outside.file}, which is not of this application.`)
  const types = await openTypes(root)
  try {
    const key = ({ id, file: path, message }: Diagnostic) => `${id} ${path} ${message}`
    const before = new Set((await types.check()).diagnostics.map(key))
    const { diagnostics } = await types.check({ proposed: files.map(({ file: path, text }) => ({ file: path, text })) })
    return { files, broken: diagnostics.filter((diagnostic) => !before.has(key(diagnostic))), left: mentions(root, symbol.split('.').at(-1)!, new Map(files.map((edited) => [edited.file, edited.text]))) }
  } finally {
    await types.close()
  }
}

/** The project has what `planImports` reads it with. */
export const readsTypes = (root: string): boolean => existsSync(join(root, 'tsconfig.json')) && hasTypeApi(installedVersion('typescript', root))

/** The imports that are missing. `planned` are the files that another fix of the same run changes: this one leaves them alone. */
export async function planImports(root: string, planned: PlannedFile[]): Promise<{ files: PlannedFile[]; outcomes: FixOutcome[] }> {
  const files: PlannedFile[] = []
  const outcomes: FixOutcome[] = []
  const types = await openTypes(root)
  try {
    const missing = Map.groupBy((await types.check()).diagnostics.filter(({ id, file }) => file && NO_NAME.has(id)), ({ file }) => file!)
    if (missing.size === 0) return { files, outcomes }
    const server = await openLanguageServer(root)
    try {
      for (const [file, found] of missing) {
        const skip = (description: string) => outcomes.push({ diagnostic: found[0]!.id, file, status: 'skipped', description })
        if (planned.some(({ path }) => path === file)) {
          skip('Another fix changes this file: run `fellow fix` again.')
          continue
        }
        const { text, added } = await server.imports(file, readFileSync(join(root, file), 'utf8'), found.map(({ id, line, message }) => ({ line: line!, code: Number(id.slice(2)), message })))
        const left = (await types.check({ files: [file], proposed: [{ file, text }] })).diagnostics.filter(({ id }) => NO_NAME.has(id))
        if (added.length > 0) {
          files.push({ path: file, content: text, intent: 'update' })
          outcomes.push({ diagnostic: found[0]!.id, file, status: 'fixed', description: `Import ${added.join(', ')}.` })
        }
        if (left.length > 0) skip(`${[...new Set(left.map(({ message }) => message))].join(' ')} No place exports it, or more than one does, or it is inside another module.`)
      }
    } finally {
      server.close()
    }
  } finally {
    await types.close()
  }
  return { files, outcomes }
}
