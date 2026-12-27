import { readFileSync, statSync } from 'node:fs'
import { basename, join } from 'node:path'
import type { Diagnostic } from '@fellowframework/core'
import { git } from '../git'

/** Keys that say whose they are: the start is fixed, and `(…)` is the part nobody can guess. */
const KEYS: [owner: string, format: RegExp][] = [
  ['this API', /\bflw_(?:[a-z]+_)?([\w-]{43})(?![\w-])/g],
  ['AWS', /\b(?:AKIA|ASIA)([0-9A-Z]{16})\b/g],
  ['Anthropic', /\bsk-ant-[a-z0-9]+-([\w-]{40,})/g],
  ['OpenAI', /\bsk-(?:proj|svcacct|admin)-([\w-]{40,})/g],
  ['Google', /\bAIza([\w-]{35})(?![\w-])/g],
  ['Google', /\bGOCSPX-([\w-]{28})(?![\w-])/g],
  ['GitHub', /\bgh[pousr]_([A-Za-z0-9]{36,})\b/g],
  ['GitHub', /\bgithub_pat_(\w{60,})\b/g],
  ['GitLab', /\bglpat-([\w-]{20,})/g],
  ['npm', /\bnpm_([A-Za-z0-9]{36})\b/g],
  ['Slack', /\bxox[abeprs]-([\w-]{20,})/g],
  ['Slack', /\bhooks\.slack\.com\/services\/T\w+\/B\w+\/(\w{20,})/g],
  ['Stripe', /\b(?:[rs]k_live|whsec)_([A-Za-z0-9]{20,})\b/g],
  ['SendGrid', /\bSG\.([\w-]{22}\.[\w-]{43})(?![\w-])/g],
  ['Telegram', /\b\d{8,10}:(AA[\w-]{33})(?![\w-])/g],
  ['Hugging Face', /\bhf_([A-Za-z0-9]{34})\b/g],
  ['DigitalOcean', /\bdo[opr]_v1_([a-f0-9]{64})\b/g],
  ['Mercado Pago', /\bAPP_USR-(\d+-\d+-[a-f0-9]{32}-\d+)\b/g],
]
const PRIVATE_KEY = /-----BEGIN (?:[A-Z]+ )*PRIVATE KEY-----(?:\\n|\s|['"`+])*([A-Za-z0-9+/=]{40,})/g
const ADDRESS = /\b(?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|rediss?|amqps?|smtps?|ldaps?|s?ftp|https?):\/\/[^\s:/@'"`]*:([^\s@/'"`]{4,})@([^\s/:?'"`,)]+)/g
/** A value given to a name that says it is a secret: `apiKey = '…'`, `"client_secret": "…"`, `TOKEN=…`. */
const NAMED = /(?<![\w$.])(?:\w*(?:secret|senha|segredo|password|passwd|token|api_?key|private_?key|access_?key))["']?\s*(?::|=(?![=>]))\s*(["'`]?)([A-Za-z0-9+/_=.~-]{16,})\1(?![\w(${[.])/gi

/** Made up for an example, a test or a document: words, sequences and repetitions, which no generator writes. */
function isMadeUp(value: string, least = 3): boolean {
  if (/example|exemplo|sample|placeholder|change-?me|your[-_]|x{4}|\*{3}|\.{3}|(.)\1{4}|012345|123456|abcdef|qwerty/i.test(value)) return true
  const times = Map.groupBy(value, (char) => char)
  const bits = [...times.values()].reduce((sum, { length }) => sum - (length / value.length) * Math.log2(length / value.length), 0)
  return bits < least
}
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
/** Digits and letters mixed, as a generator writes them (it writes hyphens too), and not words with hyphens or a number that only identifies. */
const isRandom = (value: string) =>
  value.split(/[-_.]/).reduce((mixed, part) => mixed + (/\d/.test(part) && /[a-z]/i.test(part) ? part.length : 0), 0) >= 12 && !UUID.test(value) && !isMadeUp(value, 2.6)
const isLocal = (host: string) => /^(?:localhost|127\.|0\.0\.0\.0|\[?::1|[^.]+$|.*\.(?:local|internal|test|example|invalid)$|example\.)/i.test(host)

/** `written`: code, configuration and texts of the application. Its tests and what the browser receives only show the keys that say whose they are. */
function found(text: string, written: boolean): { at: number; what: string }[] {
  const all: { at: number; end: number; what: string }[] = []
  const add = (match: RegExpExecArray, what: string) => all.push({ at: match.index, end: match.index + match[0].length, what })
  for (const [owner, format] of KEYS) for (const match of text.matchAll(format)) if (!isMadeUp(match[1]!)) add(match, `A key of ${owner}`)
  for (const match of text.matchAll(PRIVATE_KEY)) if (!isMadeUp(match[1]!.slice(0, 200))) add(match, 'A private key')
  for (const match of text.matchAll(ADDRESS)) if (!isLocal(match[2]!) && !isMadeUp(match[1]!, 0) && !/^(?:\$|%|<|\{)|^(?:password|senha|pass|user|secret|token)$/i.test(match[1]!)) add(match, 'An address with its password')
  // The same text is said once: `stripeKey = 'sk_live_…'` has a name and a format.
  if (written) for (const match of text.matchAll(NAMED)) if (isRandom(match[2]!) && !all.some(({ at, end }) => at < match.index + match[0].length && end > match.index)) add(match, 'What looks like a secret')
  return all
}

const ASSIGNED = /^[ \t]*(?:export[ \t]+)?(\w+)[ \t]*=[ \t]*(?:"([^"\n]*)"|'([^'\n]*)'|(.*?)(?:[ \t]+#.*)?)[ \t\r]*$/gm
/** Names of what is for everyone, or only says which one it is. */
const PUBLIC_NAME = /public|publishable|anon|site_?key|(?:^|_)(?:id|sha|hash|digest|fingerprint|commit|version)$/i
const SECRET_NAME = /(?:secret|senha|segredo|pass|password|passwd|passphrase|pwd|token|key|credentials?)$/i
/**
 * Whether a file of the environment has a secret, or only says which variables there are (`.env.dist`, `.envrc`). Here a
 * value that a generator wrote is one under any name, and so is the password of a database in the same machine.
 */
const hasSecrets = (text: string): boolean =>
  found(text, true).length > 0 ||
  [...text.matchAll(ADDRESS)].some(([, password]) => isRandom(password!)) ||
  [...text.matchAll(ASSIGNED)].some(([, name, double, single, plain]) => {
    const value = double ?? single ?? plain ?? ''
    if (PUBLIC_NAME.test(name!) || /^[$<{%]/.test(value)) return false
    return (/^[\w+=~.-]+$/.test(value) && isRandom(value)) || (SECRET_NAME.test(name!) && value.length >= 6 && !isMadeUp(value, 0) && !/^(?:password|secret|senha|token|local|test|dev)/i.test(value))
  })

const SKIP = /(?:^|\/)(?:bun\.lock|.*\.(?:lock|svg|map|min\.js|snap))$/
/** What the browser receives. A module may have the same name, and is code. */
const ASSET = /^(?!(?:.*\/)?modules\/)(?:.*\/)?public\//
const TEST = /(?:^|\/)tests?\/|\.(?:test|spec)\./
const MOST = 1024 * 1024

/** The files git has or would add. Without git, what the application is made of. */
function filesOf(root: string): { files: string[]; tracked: Set<string> } {
  const list = (...args: string[]) => {
    const answer = git(root, ['ls-files', '-z', ...args])
    return answer?.exitCode === 0 ? answer.stdout.split('\0').filter(Boolean) : null
  }
  const tracked = list()
  if (tracked) return { files: [...new Set([...tracked, ...list('--others', '--exclude-standard')!])], tracked: new Set(tracked) }
  const patterns = ['app.ts', '*.json', 'modules/**/*', 'src/**/*', 'infra/**/*', 'scripts/**/*']
  return { files: [...new Set(patterns.flatMap((pattern) => [...new Bun.Glob(pattern).scanSync({ cwd: root, dot: true })]))], tracked: new Set() }
}

/** The text of a file, or `null` for what is no text, is too big or cannot be read. */
function textOf(path: string): string | null {
  try {
    const stat = statSync(path, { throwIfNoEntry: false })
    const text = stat?.isFile() && stat.size <= MOST ? readFileSync(path, 'utf8') : null
    return text?.includes('\0') ? null : text
  } catch {
    return null
  }
}

/** Secrets written in the files of the project. The message says whose it is and where, and never the value. */
export function writtenSecrets(root: string): Diagnostic[] {
  const { files, tracked } = filesOf(root)
  return files.flatMap((file): Diagnostic[] => {
    if (SKIP.test(file)) return []
    const text = textOf(join(root, file))
    if (text === null) return []
    if (/^\.env(?!.*(?:example|sample|template|test))/.test(basename(file))) {
      return tracked.has(file) && hasSecrets(text) ? [{ id: 'FW-SECRET-001', severity: 'warning', rule: 'secrets-stay-out-of-the-code', file, message: 'This file has secrets of the environment, and git has it: whoever has the repository has them.', suggestion: `Run \`git rm --cached ${file}\`, add it to \`.gitignore\`, and change what it had: the history keeps it.` }] : []
    }
    return found(text, !TEST.test(file) && !ASSET.test(file)).filter(({ what }) => !(ASSET.test(file) && what === 'A key of Google')).map(({ at, what }) => ({
      id: 'FW-SECRET-001',
      severity: 'warning',
      rule: 'secrets-stay-out-of-the-code',
      file,
      line: text.slice(0, at).split('\n').length,
      message: `${what} is written here, and stays in the history of git.`,
      suggestion: 'Read it from the environment (`defineConfig`, `fellow docs configuration`), and change it at its owner: whoever read the file has it.',
    }))
  })
}
