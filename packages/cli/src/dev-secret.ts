import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { isProduction } from '@fellowframework/core/project'

/** Where `fellow dev` keeps the secret of this computer. */
export const DEV_SECRET_FILE = '.fellow/local/dev-secret'

/** The folder for what belongs to this computer alone. It keeps itself out of git, whatever the application ignores. */
export function localFolder(root: string): string {
  const folder = join(root, '.fellow/local')
  mkdirSync(folder, { recursive: true })
  if (!existsSync(join(folder, '.gitignore'))) writeFileSync(join(folder, '.gitignore'), '*\n')
  return folder
}

const read = (root: string): string | null => {
  try {
    const secret = readFileSync(join(root, DEV_SECRET_FILE), 'utf8').trim()
    return secret.length >= 32 ? secret : null
  } catch {
    return null
  }
}

/**
 * Gives FELLOW_SECRET a value on this computer when nobody set one, so that a new application signs people in before
 * anyone has to write a secret (ADR 0059). Only `fellow dev` makes it, and the other commands use the one that is there:
 * on a server, where `fellow dev` never runs, nothing is made. In production it is not read either, and the missing
 * variable stays an error.
 */
export function useDevelopmentSecret(root: string, options: { create?: boolean } = {}): void {
  if (process.env.FELLOW_SECRET || isProduction()) return
  let secret = read(root)
  if (!secret && options.create) {
    secret = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('hex')
    try {
      localFolder(root)
      writeFileSync(join(root, DEV_SECRET_FILE), `${secret}\n`, { mode: 0o600 })
    } catch {
      // A folder that cannot be written: the secret lasts as long as this process.
    }
  }
  if (secret) process.env.FELLOW_SECRET = secret
}

/** Whether FELLOW_SECRET is the one of this computer, and not one that somebody set. */
export const isDevelopmentSecret = (root: string): boolean => !!process.env.FELLOW_SECRET && process.env.FELLOW_SECRET === read(root)
