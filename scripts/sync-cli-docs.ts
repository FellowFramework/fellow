#!/usr/bin/env bun
// Regenerates packages/core/docs/cli.md from the live CLI command registry (`fellow help --json`),
// keeping the complete command, argument and option reference strictly in sync with packages/cli.
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'

interface OptionSpec {
  name: string
  type: 'boolean' | 'string'
  description: string
  multiple?: boolean
}

interface CommandMeta {
  name: string
  summary: string
  usage: string
  options: OptionSpec[]
  mutates: boolean
}

interface HelpPayload {
  data: {
    globalOptions: OptionSpec[]
    commands: CommandMeta[]
  }
}

const root = join(import.meta.dir, '..')
const bin = join(root, 'packages/cli/src/bin.ts')
const out = join(root, 'packages/core/docs/cli.md')

const proc = Bun.spawnSync(['bun', bin, 'help', '--json'], { stdout: 'pipe', stderr: 'pipe', env: { ...process.env, FELLOW_NO_LOG: '1' } })
if (proc.exitCode !== 0) {
  console.error(proc.stderr.toString())
  process.exit(1)
}
const help = JSON.parse(proc.stdout.toString()) as HelpPayload
const byName = new Map(help.data.commands.map((command) => [command.name, command]))

const GROUPS: { title: string; intro?: string; commands: string[] }[] = [
  {
    title: 'Project and development',
    intro: 'Built-in helpers (`fellow help [command]`, `fellow version`) plus commands for creating, developing, validating, migrating, inspecting and upgrading a Fellow project.',
    commands: [
      'new',
      'stack',
      'dev',
      'dev:status',
      'build',
      'deploy',
      'types',
      'check',
      'doctor',
      'migrate',
      'migrate:status',
      'schema',
      'db:explain',
      'db:query',
      'intel',
      'openapi',
      'knowledge',
      'token',
      'upgrade:check',
      'upgrade',
    ],
  },
  {
    title: 'Agents, tasks and approvals',
    intro: 'Context retrieval, task plans, Evidence Reports, human approvals, official skills, layered `.agents/` / `.claude/` setup, deterministic hooks and the stdio MCP server. See `fellow docs agents`.',
    commands: [
      'context',
      'inspect',
      'docs',
      'docs:check',
      'test',
      'fix',
      'rename',
      'simulate',
      'task:new',
      'task:check',
      'task:evidence',
      'task:list',
      'approve',
      'approvals',
      'skills',
      'skills:install',
      'agent:setup',
      'agent:check',
      'agent:budget',
      'hook',
      'mcp',
    ],
  },
  {
    title: 'Tenancy, API keys, flags, audit and retention',
    intro: 'Tenant lifecycle, quotas, cross-tenant exports, API keys, feature flags, hash-chained audit logs and data retention. See `fellow docs tenancy` and `fellow docs auth`.',
    commands: [
      'tenant:create',
      'tenant:list',
      'tenant:suspend',
      'tenant:activate',
      'tenant:limits',
      'tenant:export',
      'apikey:create',
      'apikey:list',
      'apikey:rotate',
      'apikey:revoke',
      'flag:set',
      'flag:list',
      'audit',
      'retention:run',
    ],
  },
  {
    title: 'Modules and entitlements',
    intro: 'Module validation, dependency graphs, per-tenant activation, entitlements and signed `.tgz` module packages. See `fellow docs modules`.',
    commands: [
      'module:validate',
      'module:graph',
      'module:schema',
      'module:list',
      'module:upgrade',
      'module:enable',
      'module:disable',
      'module:activate',
      'module:deactivate',
      'module:suspend',
      'module:uninstall',
      'module:keygen',
      'module:pack',
      'module:verify',
      'module:add',
      'entitlement:grant',
      'entitlement:revoke',
      'entitlement:list',
    ],
  },
  {
    title: 'Operations, queues, workflows and backups',
    intro: 'Background workers, PostgreSQL queues, durable workflows, cron schedules, error diagnostics and verified `pg_dump` backups. See `fellow docs operations`.',
    commands: [
      'work',
      'queue:status',
      'queue:list',
      'queue:dispatch',
      'queue:retry',
      'queue:cancel',
      'workflow:list',
      'workflow:show',
      'workflow:signal',
      'workflow:cancel',
      'schedule:list',
      'schedule:run',
      'errors',
      'diagnose',
      'ops:sheet',
      'ops:queries',
      'ops:cancel',
      'backup',
      'backup:verify',
      'restore',
    ],
  },
  {
    title: 'Module registries',
    intro: 'Create, serve, trust, publish to and install from static or HTTPS module registries. See `fellow docs publishing`.',
    commands: [
      'registry:init',
      'registry:serve',
      'registry:trust',
      'module:publish',
      'module:install',
      'module:yank',
      'catalog',
      'module:outdated',
    ],
  },
  {
    title: 'Generators',
    intro: 'Generators print a plan and write nothing with `--dry-run`. Re-running one is safe: identical files are `unchanged`; files that differ are a `conflict` (exit 1) unless `--force` is given.',
    commands: [
      'make:module',
      'make:entity',
      'make:resource',
      'make:search',
      'make:route',
      'make:migration',
      'make:event',
      'make:page',
      'make:policy',
      'make:middleware',
      'make:notification',
      'make:isolation',
      'make:contracts',
      'make:ci',
      'make:service',
      'make:test',
      'make:config',
      'make:factory',
      'make:auth',
      'make:job',
      'make:workflow',
      'make:schedule',
      'make:channel',
    ],
  },
]

const placed = new Set(GROUPS.flatMap((group) => group.commands))
const missing = [...byName.keys()].filter((name) => !placed.has(name))
if (missing.length > 0) {
  console.error(`Unplaced CLI commands in sync-cli-docs.ts: ${missing.join(', ')}`)
  process.exit(1)
}

function renderOption(option: OptionSpec): string {
  const sig = option.type === 'string' ? `--${option.name} <value>` : `--${option.name}`
  const rep = option.multiple ? ' _(repeatable)_' : ''
  return `- \`${sig}\`${rep} — ${option.description}`
}

function renderCommand(command: CommandMeta): string {
  const lines = [
    `### \`fellow ${command.name}\``,
    '',
    command.summary,
    '',
    '```bash',
    command.usage,
    '```',
  ]
  if (command.options.length > 0) {
    lines.push('', ...command.options.map(renderOption))
  }
  return lines.join('\n')
}

const builtins = [
  {
    name: 'help',
    summary: 'List all CLI commands, or print the full usage, arguments and options of one command (machine-readable with `--json`).',
    usage: 'fellow help [command]',
    options: [],
    mutates: false,
  },
  {
    name: 'version',
    summary: 'Print the installed Fellow Framework version (also available via `--version`).',
    usage: 'fellow version',
    options: [],
    mutates: false,
  },
]

const sections: string[] = [
  `# CLI

Every command accepts \`--json\`, \`--pretty\` and \`--cwd <dir>\`. With \`--json\` the output is one compact JSON line (up to about 45% shorter than indented, for agents and pipelines; add \`--pretty\` for indented output):

\`\`\`json
{ "ok": true, "command": "check", "exitCode": 0, "data": {}, "diagnostics": [] }
\`\`\`

stdout then holds that object and nothing else: logs the application writes while the command runs (a job's
\`log.info\` during \`fellow work --once --json\`, for example) go to stderr as JSON lines. \`fellow mcp\` does the same,
since stdout carries the MCP protocol.

This page lists all ${help.data.commands.length} CLI commands (plus \`help\` and \`version\`) with their arguments and options. The same reference is available in your terminal via \`fellow help [command]\` (or \`fellow help --json\`).

## Global options

| Option | Type | Description |
|---|---|---|
${help.data.globalOptions.map((o) => `| \`--${o.name}${o.type === 'string' ? ' <dir>' : ''}\` | ${o.type} | ${o.description} |`).join('\n')}
| \`--help\`, \`-h\` | boolean | Print usage and options for the given command. |
| \`--version\` | boolean | Print the installed Fellow Framework version. |

Global options are accepted anywhere before \`--\`. Everything after \`--\` is treated as a positional argument so free text (search queries, task requests) is never parsed as an option.

## Exit codes

| Code | Meaning |
|---|---|
| 0 | Success |
| 1 | Problems found: diagnostics, failing tests, generator conflicts |
| 2 | Invalid usage |
| 3 | Environment not ready: variables, database, missing tools |
| 70 | Internal error (a bug in Fellow) |`,
]

for (const group of GROUPS) {
  const entries = group.title === 'Project and development'
    ? [...builtins, ...group.commands.map((name) => byName.get(name)!)]
    : group.commands.map((name) => byName.get(name)!)
  sections.push(
    [
      `## ${group.title}`,
      ...(group.intro ? ['', group.intro] : []),
      '',
      ...entries.map(renderCommand),
    ].join('\n\n'),
  )
}

sections.push(`## Generator field types

\`make:resource\` also creates a factory; with \`--page\` it adds an index page (list, pagination, form) in Vue or React matching the project. Both \`make:resource --page\` and \`make:auth\` localize generated UI copy via \`--locale en|pt-BR|es\` (or detect it from \`fellow.json\` / \`<html lang>\`).

Fields: \`name:type\`, comma-separated; append \`?\` for nullable. \`id\`, \`tenant_id\`, \`created_at\` and \`updated_at\` are
added automatically.

| Type | Column | Schema | Form field (\`--page\`) |
|---|---|---|---|
| \`string\` | \`text\` | \`z.string().min(1).max(255)\`, trimmed on input | text input |
| \`text\` | \`text\` | \`z.string()\` | textarea |
| \`int\` / \`number\` | \`integer\` / \`double precision\` | \`z.int32()\` / \`z.number()\` | number input |
| \`bool\` | \`boolean\` | \`z.boolean()\` | checkbox |
| \`uuid\` | \`uuid\` | \`z.uuid()\` | text input |
| \`timestamp\` | \`timestamptz\` | \`z.date()\` (input: \`z.coerce.date()\`) | date and time |
| \`strings\` | \`text[]\` | \`z.array(z.string().min(1).max(255))\`, items trimmed on input | text input, comma-separated |
| \`uuids\` | \`uuid[]\` | \`z.array(z.uuid())\`, items trimmed on input | text input, comma-separated |
| \`json\` | \`jsonb\` | a JSON object or array: \`z.union([z.record(z.string(), z.json()), z.array(z.json())])\` | textarea with JSON |

\`json\` takes an object or an array, not a bare number or boolean: the database driver cannot bind those to a \`jsonb\`
parameter. There is no list of integers: by design in Bun 1.5.0 (oven-sh/bun#51179), Bun's PostgreSQL client returns
\`integer[]\` and \`real[]\` as typed arrays (\`Int32Array\` / \`Float32Array\`) on binary/prepared runs, which
\`JSON.stringify\` serializes as objects unless converted with \`Array.from()\` (\`text[]\` and \`uuid[]\` come back as
plain arrays). Keep such lists in \`json\` or a child table, or normalize with \`Array.from()\`.

Names come from the entity in English: \`records.document\` gives the table \`records_documents\`, the routes
\`records.documents.create\` and the path \`/api/records/documents\`. For an entity named in another language, where the
English plural reads wrong (\`reunioes.votacao\` → \`reunioes_votacaos\`), pass \`--table votacoes\` to \`make:entity\` or
\`make:resource\`: the table becomes \`reunioes_votacoes\` (the module prefix is added when missing; at most 63
characters). Later generators for that entity (\`make:resource\`, \`make:factory\`, \`make:policy\`) read the table from the
entity file, so it is given once. Route ids, paths and labels keep the English plural.`)

writeFileSync(out, `${sections.join('\n\n').replace(/\n{3,}/g, '\n\n')}\n`)
console.log(`Wrote ${out} (${help.data.commands.length} commands + 2 built-ins).`)
