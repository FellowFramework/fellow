import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { Diagnostic, RouteAccess } from '@fellowframework/core'
import type { Project } from '@fellowframework/core/project'
import { APPROVAL_ACTIONS, type Approval, type PendingApproval, readApprovals, recordApproval, splitDefineApp, withoutComments } from './approvals'
import { hashContent } from './snapshot'

/**
 * Who may do what, written down in `.fellow/access.json` as a person approved it. The file is a ceiling: the
 * application may grant less than it at any time, and `fellow build` refuses to produce something that grants more.
 */
export const ACCESS_FILE = '.fellow/access.json'
/** Target of the `auth.change` approval that vouches for the file. */
export const ACCESS_TARGET = 'access'

export interface AccessSurface {
  /** Role: the permissions it gives. */
  roles: Record<string, string[]>
  /** Route, page or channel: `public`, `authenticated`, `tenant` or the permission it asks for. */
  entries: Record<string, string>
  /** Module: the lines that refuse somebody, or that ask whether somebody may. */
  checks: Record<string, string[]>
  /** Code that opens a session, compares a password or issues a credential: digest of each declaration. */
  signIn: Record<string, string>
  /** Rules about one record (`definePolicy`) and what their files declare: digest of each declaration. */
  policies: Record<string, string>
  /** Options of `defineApp` that decide access: digest of each value. */
  app: Record<string, string>
}

export interface AccessChange {
  about: keyof AccessSurface
  subject: string
  /** One line for the person who decides. */
  text: string
}

/** Opens a session, compares a password, or issues or accepts a credential. */
const SIGN_IN =
  /\b(?:startSession|signToken|createApiKey|rotateApiKey|verifyPassword|createOidcClient|createEdgeAuth|jwksBearer|userinfoBearer|apiKeyBearer|buildIdentity)\b|\bpassword\s*\.\s*verify(?:Sync)?\b|\bsignature\s*:\s*['"]external['"]/
/** Refuses somebody, or asks whether somebody may. */
const CHECK = /\bhasPermission\s*\(|\berrors\s*\.\s*(?:forbidden|unauthorized|unauthenticated)\s*\(|\.\s*(?:authorize|can)\s*\(\s*['"]|\b40[13]\b/
/** Options of `defineApp` that decide who reaches what. Text, pages, limits and appearance are left out. */
const ACCESS_OPTIONS = new Set(['approvals', 'auditDenials', 'bearer', 'knowledge', 'middleware', 'moduleActivation', 'openapi', 'opsDashboard', 'security', 'session', 'tenancy'])

const sorted = <T>(record: Record<string, T>): Record<string, T> => Object.fromEntries(Object.entries(record).sort(([a], [b]) => (a < b ? -1 : 1)))
const compact = (code: string) => code.replace(/\s+/g, ' ').trim()

/** Declarations of a file, by name: from a line that starts one in the first column to the next such line. */
export function declarationsOf(code: string): { name: string; text: string }[] {
  const starts = [...code.matchAll(/^(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:async\s+)?(?:abstract\s+)?(?:const|let|var|function\*?|class|enum)\s+([\w$]+)|^export\s+default\b/gm)]
  return starts.map((match, index) => ({ name: match[1] ?? 'default', text: compact(code.slice(match.index, starts[index + 1]?.index)) }))
}

function entry(access: RouteAccess, tenant?: string): string {
  const who = typeof access === 'string' ? access : access.permission
  return tenant === 'none' && who !== 'public' ? `${who}, without a tenant` : who
}

/** The access the code gives now. */
export function accessOf(project: Project): AccessSurface {
  const surface = structuredClone(EMPTY)
  const own = new Set<string>()
  const files = new Map<string, string>()
  for (const module of project.modules) {
    for (const [role, { permissions }] of Object.entries(module.manifest?.roles ?? {})) surface.roles[role] = [...permissions].sort()
    for (const { contract } of module.routes) surface.entries[contract.id] = entry(contract.access, contract.tenant)
    for (const channel of module.channels) surface.entries[`channel ${channel.name}`] = channel.access === 'public' ? 'public' : (channel.permission ?? 'tenant')
    const checks: string[] = []
    for (const { file, code } of module.sources) {
      own.add(file)
      const plain = withoutComments(code)
      files.set(file, plain)
      for (const line of plain.split('\n')) if (CHECK.test(line)) checks.push(compact(line))
      readDeclarations(surface, file, plain)
    }
    if (checks.length > 0) surface.checks[module.id] = checks.sort()
  }
  // Code of `src/` may open a session, too.
  for (const file of new Bun.Glob('src/**/*.ts').scanSync({ cwd: project.root })) {
    const path = file.replaceAll('\\', '/')
    if (own.has(path) || path === 'src/fellow.gen.ts' || /(?:^|\/)tests?\/|\.test\.ts$/.test(path)) continue
    files.set(path, withoutComments(readFileSync(join(project.root, path), 'utf8')))
    readDeclarations(surface, path, files.get(path)!)
  }
  surface.app = optionsOf(project.root, files)
  const { roles, entries, checks, signIn, policies, app } = surface
  return { roles: sorted(roles), entries: sorted(entries), checks: sorted(checks), signIn: sorted(signIn), policies: sorted(policies), app: sorted(app) }
}

interface Named {
  name: string
  text: string
  /** The name it has where it is written, when it is imported: `*` for a whole file. */
  original?: string
}

/** What a file has a name for: what it imports and what it declares. */
const namesOf = (code: string): Named[] => [
  ...[...code.matchAll(/\bimport\s+(?:type\s+)?([\s\S]*?)\s+from\s+(['"][^'"]+['"])/g)].flatMap(([, names, from]) => [...names!.matchAll(/(?:([\w$]+|\*)\s+as\s+)?([\w$]+)\s*(?=[,}]|$)/g)].map(([, original, name]) => ({ name: name!, text: `${name} from ${from}`, original: original ?? name! }))),
  ...declarationsOf(code),
]
const mentions = (text: string, name: string) => new RegExp(`(?<![\\w$.])${name.replaceAll('$', '\\$')}(?![\\w$])`).test(text)

/** The code of the application that runs when `text` does: what it names, and what that names in turn, in the files where it is. */
function runs(text: string, around: Named[], files: ReadonlyMap<string, string>): string[] {
  const known = new Map<string, Named[]>()
  const inFile = (file: string) => known.get(file) ?? known.set(file, namesOf(files.get(file)!)).get(file)!
  const found = new Set<string>()
  const queue = [{ code: text, near: around }]
  for (const { code, near } of queue) {
    for (const item of near) {
      if (!mentions(code, item.name)) continue
      if (!item.original) {
        if (!found.has(item.text)) queue.push({ code: item.text, near })
        found.add(item.text)
      } else if (/ from ['"][.~]/.test(item.text)) {
        const wanted = item.original === '*' ? [...code.matchAll(new RegExp(`\\b${item.name.replaceAll('$', '\\$')}\\.([\\w$]+)`, 'g'))].map((match) => match[1]!) : [item.original]
        for (const [file, whole] of files) {
          if (!wanted.some((name) => whole.includes(name))) continue
          for (const one of inFile(file)) {
            if (one.original || !wanted.includes(one.name) || found.has(one.text)) continue
            found.add(one.text)
            queue.push({ code: one.text, near: inFile(file) })
          }
        }
      }
    }
  }
  return [...found].sort()
}

/**
 * The options of app.ts that decide access, each with the imports and declarations it names: `bearer: [partnerKey()]`
 * changes when `partnerKey` comes from somewhere else. The function in `session.current` says the roles of everybody, so
 * what it runs counts too, in the files where it is. An app.ts that cannot be read by option counts as a whole.
 */
function optionsOf(root: string, files: ReadonlyMap<string, string>): Record<string, string> {
  const file = join(root, 'app.ts')
  if (!existsSync(file)) return {}
  const code = withoutComments(readFileSync(file, 'utf8')).trim()
  const split = splitDefineApp(code)
  if (!split || split.options.some(({ key }) => key === null)) return { 'app.ts': hashContent(compact(code)) }
  const around = namesOf(split.before)
  const options: Record<string, string> = {}
  for (const { key, text } of split.options) {
    if (!ACCESS_OPTIONS.has(key!)) continue
    const named = around.filter(({ name }) => mentions(text, name))
    const does = key === 'session' ? runs(text, around, files) : []
    const asked = [text, ...does].some((code) => mentions(code, 'current'))
    options[key!] = hashContent([text, ...named.map((item) => item.text), ...(asked ? does : [])].join('\n'))
  }
  return options
}

function readDeclarations(surface: AccessSurface, file: string, plain: string): void {
  const policies = /\bdefinePolicy\s*\(/.test(plain)
  if (!policies && !SIGN_IN.test(plain)) return
  for (const { name, text } of declarationsOf(plain)) {
    if (policies) surface.policies[`${file} ${name}`] = hashContent(text)
    else if (SIGN_IN.test(text)) surface.signIn[`${file} ${name}`] = hashContent(text)
  }
}

/** `modules/accounts/services/accounts.ts signIn` as a person reads it. */
function declaration(subject: string): string {
  const [file, name] = subject.split(' ')
  return name === 'default' ? file! : `${name} in ${file}`
}

const RANK: Record<string, number> = { public: 0, authenticated: 1, tenant: 1 }
const withoutTenant = (value: string) => value.endsWith(', without a tenant')

/** What `now` allows and `approved` did not, or decides in another way. Less access is never listed. */
export function widenedAccess(approved: AccessSurface, now: AccessSurface): AccessChange[] {
  const changes: AccessChange[] = []
  const add = (about: AccessChange['about'], subject: string, text: string) => changes.push({ about, subject, text })
  for (const [role, permissions] of Object.entries(now.roles)) {
    const before = approved.roles[role]
    const gained = permissions.filter((permission) => !before?.includes(permission))
    if (gained.length > 0) add('roles', role, `role ${role} ${before ? 'also gets' : 'is new and gets'} ${gained.join(', ')}`)
  }
  for (const [id, access] of Object.entries(now.entries)) {
    const before = approved.entries[id]
    if (before === access) continue
    if (before === undefined) {
      if (access === 'public') add('entries', id, `${id} is new and public: it answers without a login`)
      continue
    }
    const [from, to] = [before, access].map((value) => value.replace(', without a tenant', '')) as [string, string]
    const wider = from !== to && (RANK[to] ?? 2) <= (RANK[from] ?? 2)
    if (wider || (withoutTenant(access) && !withoutTenant(before) && before !== 'public')) add('entries', id, `${id} answered to ${before}, and now to ${access}`)
  }
  for (const [module, lines] of Object.entries(approved.checks)) {
    const left = [...(now.checks[module] ?? [])]
    for (const line of lines) {
      const at = left.indexOf(line)
      if (at >= 0) left.splice(at, 1)
      else if (Object.keys(now.entries).some((id) => id.startsWith(`${module}.`))) add('checks', module, `a check left the module ${module}: ${line.slice(0, 160)}`)
    }
  }
  for (const [about, what] of [['signIn', 'sign-in code'], ['policies', 'policy']] as const) {
    // The same declaration in another file, or with another name around it, decides the same.
    const [before, after] = [approved[about], now[about]]
    const [known, current] = [new Set(Object.values(before)), new Set(Object.values(after))]
    for (const [subject, digest] of Object.entries(after)) if (!known.has(digest)) add(about, subject, `${what} ${subject in before ? 'changed' : 'is new'}: ${declaration(subject)}`)
    for (const [subject, digest] of Object.entries(before)) if (!(subject in after) && !current.has(digest)) add(about, subject, `${what} left: ${declaration(subject)}`)
  }
  for (const key of new Set([...Object.keys(approved.app), ...Object.keys(now.app)])) {
    if (approved.app[key] !== now.app[key]) add('app', key, key === 'app.ts' ? 'app.ts changed' : `\`${key}\` in app.ts ${!(key in now.app) ? 'was removed' : key in approved.app ? `changed${key === 'session' ? ', or what its `current` does' : ''}` : 'is new'}`)
  }
  return changes
}

export const accessDigest = (surface: AccessSurface): string => hashContent(JSON.stringify(surface))

const EMPTY: AccessSurface = { roles: {}, entries: {}, checks: {}, signIn: {}, policies: {}, app: {} }

/** Writes the access of a new application down as its starting point. */
export function startAccess(project: Project, approvedBy: string, reason: string): void {
  const surface = accessOf(project)
  writeAccess(project.root, surface)
  recordApproval(project.root, { action: 'auth.change', target: ACCESS_TARGET, digest: accessDigest(surface), approvedBy, approvedAt: new Date().toISOString(), reason })
}

export function readAccess(root: string): AccessSurface | null {
  const file = join(root, ACCESS_FILE)
  if (!existsSync(file)) return null
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as AccessSurface
  } catch {
    return null
  }
}

export function writeAccess(root: string, surface: AccessSurface): void {
  const file = join(root, ACCESS_FILE)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, `${JSON.stringify(surface, null, 2)}\n`)
}

export interface AccessState {
  /** The application asks for the lock in app.ts, or a person already approved the file once. */
  locked: boolean
  /** Why the file cannot answer for anything: it is missing, or is not the one that was approved. */
  problem: string | null
  /** What the code allows and nobody approved. */
  changes: AccessChange[]
  now: AccessSurface
  approval?: Approval
}

/**
 * `approvals` of app.ts, read without running it: a build may have none of the variables it needs. A list that is not
 * written out counts as asking for everything.
 */
export function declaredApprovals(root: string): Set<string> {
  const file = join(root, 'app.ts')
  if (!existsSync(file)) return new Set()
  const code = withoutComments(readFileSync(file, 'utf8')).trim()
  const option = splitDefineApp(code)?.options.find(({ key }) => key === 'approvals')?.text ?? /\bapprovals\s*:\s*\[[^\]]*\]/.exec(code)?.[0]
  if (option === undefined) return new Set()
  const list = /^['"]?approvals['"]?\s*:\s*\[([^\]]*)\]$/.exec(option)?.[1]
  return new Set(list === undefined ? Object.keys(APPROVAL_ACTIONS) : [...list.matchAll(/['"]([\w.]+)['"]/g)].map(([, action]) => action!))
}

export function accessState(project: Project): AccessState {
  const now = accessOf(project)
  let approval: Approval | undefined
  try {
    approval = readApprovals(project.root).find((entry) => entry.action === 'auth.change' && entry.target === ACCESS_TARGET)
  } catch (cause) {
    return { locked: true, problem: (cause as Error).message.replace(/\.$/, ''), changes: [], now }
  }
  if (!approval && !declaredApprovals(project.root).has('auth.change')) return { locked: false, problem: null, changes: [], now }
  // The code is what was approved, to the letter: whatever happened to the file changes nothing.
  if (approval?.digest === accessDigest(now)) return { locked: true, problem: null, changes: [], now, approval }
  const approved = readAccess(project.root)
  const problem = !approval
    ? 'nobody approved it yet'
    : !approved
      ? `${ACCESS_FILE} ${existsSync(join(project.root, ACCESS_FILE)) ? 'cannot be read' : 'is missing'}`
      : approval.digest !== accessDigest(approved)
        ? `${ACCESS_FILE} is not the one ${approval.approvedBy} approved`
        : null
  return { locked: true, problem, changes: approved && !problem ? widenedAccess({ ...EMPTY, ...approved }, now) : [], now, ...(approval && { approval }) }
}

const count = (n: number, one: string) => `${n} ${n === 1 ? one : `${one}s`}`
const names = (list: string[], most = 12) => `${list.slice(0, most).join(', ')}${list.length > most ? ` and ${list.length - most} more` : ''}`

/** The whole access, for whoever approves it for the first time. */
export function describeAccess({ roles, entries, signIn, policies }: AccessSurface): string[] {
  const open = Object.keys(entries).filter((id) => entries[id] === 'public')
  const anyone = Object.keys(entries).filter((id) => entries[id]!.startsWith('authenticated'))
  return [
    ...Object.entries(roles).map(([role, permissions]) => `role ${role}: ${names(permissions) || 'no permission'}`),
    `${count(open.length, 'route')} answer${open.length === 1 ? 's' : ''} without a login${open.length > 0 ? `: ${names(open)}` : ''}`,
    ...(anyone.length > 0 ? [`${count(anyone.length, 'route')} answer${anyone.length === 1 ? 's' : ''} to anyone who signed in: ${names(anyone)}`] : []),
    ...(Object.keys(signIn).length > 0 ? [`sign-in code: ${names(Object.keys(signIn).map(declaration))}`] : []),
    ...(Object.keys(policies).length > 0 ? [`policies: ${names(Object.keys(policies).map(declaration))}`] : []),
  ]
}

/** What waits for a person, in one line each. */
export const waiting = ({ problem, changes, now }: AccessState): string[] => (problem ? [`Who may do what: ${problem}. The code gives this access now:`, ...describeAccess(now)] : changes.map(({ text }) => text))

/** The approval the lock asks for, or null when nothing waits. */
export function pendingAccess(state: AccessState): PendingApproval | null {
  const why = waiting(state)
  return why.length === 0 ? null : { action: 'auth.change', target: ACCESS_TARGET, digest: accessDigest(state.now), why: why.join('\n'), command: `fellow approve auth.change ${ACCESS_TARGET}` }
}

/**
 * What the lock requires of a task, in the place of reading its files one by one: what waits, or what a person
 * approved since the task began. Undefined without the lock.
 */
export function accessRequired(state: AccessState, since = ''): Pick<PendingApproval, 'action' | 'target' | 'digest' | 'why'>[] | undefined {
  if (!state.locked) return undefined
  const pending = pendingAccess(state)
  if (pending) return [{ action: pending.action, target: pending.target, digest: pending.digest, why: pending.why.replaceAll('\n', '; ') }]
  const { approval } = state
  return approval && since && approval.approvedAt > since ? [{ action: approval.action, target: approval.target, digest: approval.digest, why: `Who may do what, as written in ${ACCESS_FILE}` }] : []
}

const ASK = 'Ask a person to run `fellow approve` in a terminal. Without it, `fellow build` refuses.'

/** FW-APPROVAL-003, a warning while the change is written; the same thing stops `fellow build` as FW-APPROVAL-001. */
export function accessDiagnostics(state: AccessState, severity: 'warning' | 'error' = 'warning'): Diagnostic[] {
  const base = { id: severity === 'error' ? 'FW-APPROVAL-001' : 'FW-APPROVAL-003', severity, rule: 'access-approved' } as const
  if (state.problem) {
    // An image without the files of \`.fellow/\` looks the same as an application nobody looked at.
    const suggestion = `${ASK} If somebody did already, .fellow/approvals.json and ${ACCESS_FILE} are not here: they belong in git and in what the image is built from (\`.dockerignore\`).`
    return [{ ...base, file: ACCESS_FILE, message: `Who may do what is not known to be approved: ${state.problem}.`, suggestion }]
  }
  return state.changes.map(({ about, subject, text }) => ({
    ...base,
    file: about === 'signIn' || about === 'policies' ? subject.split(' ')[0]! : about === 'app' ? 'app.ts' : ACCESS_FILE,
    message: `Nobody approved this access: ${text}.`,
    suggestion: ASK,
    data: { about, subject },
  }))
}
