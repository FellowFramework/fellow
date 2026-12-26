import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { isPage, withoutComments, type Project } from '@fellowframework/core/project'
import { accessState } from './agent/access'
import { splitDefineApp } from './agent/approvals'
import { asksForStrict } from './agent/gate'
import { HOOK_FILES, asksForGate } from './agent/layer'
import { asksForLint } from './agent/lint'
import { uncheckedVueFiles } from './agent/types'
import { folderInRepository } from './ci'
import { asksForContracts } from './generators'

/** A check or a lock that a new project has on and this one has off, with what turns it on. */
export interface Off {
  id: string
  what: string
  how: string
}

const read = (file: string) => (existsSync(file) ? readFileSync(file, 'utf8') : '')
const list = (names: string[], most = 6) => `${names.slice(0, most).join(', ')}${names.length > most ? ` and ${names.length - most} more` : ''}`

/** Whether a file with one of these names says it. */
function some(dir: string, patterns: string[], says: (text: string) => boolean): boolean {
  return patterns.some((pattern) => [...new Bun.Glob(pattern).scanSync({ cwd: dir, dot: true })].some((file) => says(read(join(dir, file)))))
}

/**
 * What a new project has on and this one does not. Nothing new turns itself on in a project that exists (`fellow docs
 * versioning`), so somebody has to say that it is there. Everything is read from the files: `app.ts` does not run.
 */
export async function whatIsOff(project: Project): Promise<Off[]> {
  const { root } = project
  const off: Off[] = []
  // A site has no routes to protect, and a new one has none of these.
  if (project.modules.length === 0) return off
  const add = (id: string, what: string, how: string) => off.push({ id, what, how })
  // Without the options written out, in an `app.ts` made another way, nothing is said of them.
  const options = splitDefineApp(withoutComments(read(join(root, 'app.ts'))).trim())?.options
  const option = (name: string) => options?.find(({ key }) => key === name)?.text
  const routes = project.modules.flatMap((module) => module.routes.map(({ contract }) => contract))

  let linted = false
  try {
    linted = asksForLint(root)
  } catch {
    linted = true // `fellow check` says that the file cannot be read (FW-LINT-002).
  }
  if (!linted) add('lint', 'The linter inside `fellow check`: a promise that nobody waits for, a case that a `switch` forgot.', '`fellow make:ci` writes its rules in `bunfig.toml`.')
  const vue = await uncheckedVueFiles(root)
  if (vue > 0) add('vue-types', `The types of ${vue} \`.vue\` file(s): a name that does not exist, a prop that the page never gives.`, '`fellow docs vue`, "Type checking".')
  const unproved = project.modules.filter((module) => module.routes.some(({ contract }) => !isPage(contract)) && !some(root, [`${module.dir}/tests/**/*.ts`], asksForContracts)).map(({ id }) => id)
  if (unproved.length > 0) add('contracts', `Routes called with drawn values, to prove what their contracts say. Without it: ${list(unproved)}.`, '`bun add -d fast-check`, then `fellow make:contracts <module>`.')
  const hooks = HOOK_FILES.map((path) => read(join(root, path))).filter((text) => /\bhook stop\b/.test(text))
  if (hooks.some((text) => !asksForGate(text))) add('gate', 'What an agent changed is checked before its turn ends, tests included, and goes back to it while it does not pass.', '`fellow agent:setup --gate`: `fellow docs agents`, "Before an agent ends".')
  if (!asksForStrict(root)) add('strict', 'A warning fails the check of the project.', '`"check": "fellow check --strict --tests"` in `package.json`, when no warning is left.')
  const repository = join(root, ...folderInRepository(root).split('/').filter(Boolean).map(() => '..'))
  if (!some(repository, ['.github/workflows/*.yml', '.github/workflows/*.yaml', '.gitlab-ci.yml'], (text) => /\b(?:fellow|run)\s+check\b/.test(text))) {
    add('ci', 'The check on every change that is sent, before it is merged.', '`fellow make:ci` writes the workflow of GitHub Actions.')
  }
  if (!accessState(project).locked) add('access', '`fellow build` refuses code that gives more access than a person approved.', 'A person runs `fellow approve auth.change`: `fellow docs auth`, "Access a person approved".')
  if (option('loginPath') && /^$|\{(?!.*\bcurrent\b)/.test(option('session') ?? '')) add('current', 'A role that is taken away is gone at the next request, and not when the session ends.', '`session: { current }` in `app.ts`: `fellow docs auth`, "A role that is taken away".')
  if (options && !/\bverifyStatus\s*:\s*true\b/.test(option('tenancy') ?? '') && routes.some((contract) => contract.access !== 'public')) {
    add('suspended', 'A suspended tenant (`fellow tenant:suspend`) is refused.', '`tenancy: { verifyStatus: true }` in `app.ts`.')
  }
  if (project.modules.some((module) => module.migrations.length > 0) && !read(join(root, '.env.example')).includes('FELLOW_MIGRATE_DATABASE_URL')) {
    add('roles', 'The tables belong to a role that only the migrations know: the application cannot switch off row-level security, nor change the audit trail.', '`fellow doctor` says whose they are. `FELLOW_MIGRATE_DATABASE_URL`: `fellow docs deployment`, "Two roles".')
  }
  if (options && !option('atomicAudit') && routes.some((contract) => contract.method !== 'GET')) {
    add('atomic', 'A change and the audit row that says who did it are saved together, or not at all.', '`atomicAudit: true` in `app.ts`, and `atomic: true` in the routes that FW-ROUTE-018 names.')
  }
  if (routes.some(isPage) && !some(root, ['app.ts', '*.d.ts', 'src/**/*.ts'], (text) => /\bdatesAsText\s*:\s*true\b/.test(text))) {
    add('browser-types', 'The types of the browser say what arrives: a date is text, and a form has the fields of its route.', '`datesAsText` and `strictForms` in `app.ts`: `fellow docs pages`, "The page and its component".')
  }
  return off
}
