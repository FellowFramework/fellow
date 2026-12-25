// Commands of other tools that put something in production, or change or show a secret. The `PreToolUse` hook asks a
// person before an agent runs one. The list is of tools whose command says what it does; a script of the project says
// it in `operations.deploy.run` (app.ts), and what neither names goes through (ADR 0038).
import { commandOf, parseShell, type ShellCommand } from './shell'

const PUBLISHES: Record<string, RegExp> = {
  aws: /^(?:ecs update-service|lambda update-function-code|s3 sync|deploy |cloudformation (?:deploy|update-stack|execute-change-set))/,
  caprover: /^deploy/,
  cdk: /^(?:deploy|destroy)/,
  docker: /^(?:push|image push|stack (?:deploy|rm)|service (?:update|rollback|rm)|buildx build .*--push)/,
  eb: /^deploy/,
  firebase: /^deploy/,
  fly: /^deploy/,
  gcloud: /\bdeploy\b/,
  gh: /^(?:release create|workflow run)/,
  heroku: /^(?:container:release|releases:rollback|pipelines:promote)/,
  helm: /^(?:install|upgrade|rollback|uninstall)/,
  kamal: /^(?:deploy|redeploy|rollback|setup)/,
  kubectl: /^(?:apply|create|delete|patch|replace|rollout (?:restart|undo)|scale|set)/,
  netlify: /^deploy/,
  npm: /^publish/,
  bun: /^publish/,
  pulumi: /^(?:up|destroy)/,
  railway: /^(?:up|redeploy)/,
  serverless: /^(?:deploy|remove)/,
  sst: /^(?:deploy|remove)/,
  terraform: /^(?:apply|destroy)/,
  vercel: /^(?:deploy|promote|rollback|alias)|--prod\b/,
  wrangler: /^(?:deploy|publish|rollback|versions deploy|triggers deploy|pages (?:deploy|publish))/,
}

const SECRETS: Record<string, RegExp> = {
  aws: /^(?:secretsmanager (?!list|describe)|ssm (?:put|get|delete)-parameter|iam create-access-key)/,
  az: /^keyvault secret (?:set|show|delete|download)/,
  bao: /^(?:kv (?!list|metadata get)|read|write|delete|unwrap|token create)/,
  docker: /^secret (?:create|rm)/,
  doppler: /^secrets(?! --only-names)/,
  fly: /^secrets (?:set|unset|import)/,
  gcloud: /^secrets (?:create|delete|versions)/,
  gh: /^secret (?:set|delete|remove)/,
  heroku: /^config(?::(?:get|set|unset))?(?:\s|$)/,
  infisical: /^(?:secrets|export)/,
  kubectl: /^(?:create secret|get secrets? .*-o)/,
  netlify: /^env:(?:get|set|unset|import)/,
  op: /^(?:read|inject|item (?:get|create|edit|delete))/,
  railway: /^variables/,
  sops: /^(?:-d|--decrypt|decrypt|edit|set)/,
  vault: /^(?:kv (?!list|metadata get)|read|write|delete|unwrap|token create)/,
  vercel: /^env (?:add|pull|rm|update)/,
  wrangler: /^(?:secret (?!list)|pages secret (?!list)|versions secret (?!list))/,
}

/** Commands that print a file they are given. */
const PRINTS = new Set(['awk', 'base64', 'bat', 'cat', 'cut', 'diff', 'grep', 'head', 'hexdump', 'jq', 'less', 'more', 'nl', 'od', 'perl', 'rg', 'sed', 'sort', 'strings', 'tac', 'tail', 'uniq', 'xxd'])

/** Counts, answers yes or no, or prints only the names: `cut -d= -f1 .env`. */
const SHOWS_NO_VALUE = /^(?:grep|rg)(?: .*)? -[a-zA-Z]*[cqlL]|^cut -d ?= -f ?1(?:\s|$)/

const ALIASES: Record<string, string> = { flyctl: 'fly', tofu: 'terraform', podman: 'docker', sls: 'serverless' }

/** The tool a command runs, through `bunx`, `bun x` or a version (`bunx wrangler@4 deploy`). */
export function toolOf(words: string[]): { name: string; args: string[] } {
  let { name, args } = commandOf(words)
  if (name === 'bunx' || (name === 'bun' && args[0] === 'x')) {
    const rest = (name === 'bunx' ? args : args.slice(1)).filter((arg, index, all) => !(arg.startsWith('-') && all.slice(0, index).every((before) => before.startsWith('-'))))
    name = (rest[0] ?? '').replace(/(?<=.)@.*$/, '')
    args = rest.slice(1)
  }
  return { name: ALIASES[name] ?? name, args }
}

const ASIDE = /^(?:(?:bun(?:x)? )?(?:run )?(?:--bun )?(?:fellow )?(?:build|check|test|lint|migrate|install|typecheck)\b|cd |echo |export |set )/

/** What a command runs, whatever runs it: `sh ./infra/ship.sh now` and `bash ../infra/ship.sh now` are the same. */
function essence(words: string[]): string[] {
  const { name, args } = commandOf(words)
  const all = [name, ...args]
  let at = 0
  while (at < all.length - 1 && (/^(?:sh|bash|zsh|dash|ksh|bun|deno|python3?|run)$/.test(all[at]!) || (at > 0 && all[at]!.startsWith('-')))) at++
  return all.slice(at).map((word) => word.replace(/^(?:\.{0,2}\/)+/, ''))
}

/** The same file or word. A command may name the file from another folder, or by its whole path. */
const same = (one: string, other: string) => one === other || one.endsWith(`/${other}`) || other.endsWith(`/${one}`)

/** Whether a command is, or begins, the deploy `app.ts` declares. */
function isDeclaredDeploy(command: ShellCommand, declared: string): boolean {
  const given = essence(command.words)
  return parseShell(declared)
    .filter(({ words }) => words.length > 0 && !ASIDE.test(words.join(' ')))
    .map(({ words }) => essence(words))
    .some((part) => part.length <= given.length && part.every((word, index) => same(word, given[index]!)))
}

/** Why a person has to confirm this command, or null. */
export function riskOf(command: ShellCommand, isSecretFile: (path: string) => boolean, declared: string | null): string | null {
  const { name, args } = toolOf(command.words)
  const line = args.join(' ')
  if (declared && isDeclaredDeploy(command, declared)) return 'This is the production deploy `app.ts` declares. `fellow deploy` runs it after a person approves the commit.'
  if (PUBLISHES[name]?.test(line)) return `\`${name} ${args.slice(0, 2).join(' ')}\` changes what is in production, and that needs a person to confirm it.`
  if (name === 'bun' && /^(?:run )?(?:--\S+ )*(?:deploy|release|publish)(?:[:\s]|$)/.test(line)) return `The script "${line.replace(/^run /, '').split(' ')[0]}" may change what is in production, and that needs a person to confirm it.`
  if (SECRETS[name]?.test(line)) return `\`${name} ${args.slice(0, 2).join(' ')}\` changes or shows a secret, and that needs a person to confirm it.`
  if (PRINTS.has(name) && !SHOWS_NO_VALUE.test(`${name} ${line}`) && args.some((arg) => !arg.startsWith('-') && isSecretFile(arg))) return 'This prints the secrets of an environment file into the conversation. `fellow doctor` says what is missing without showing values.'
  return null
}
