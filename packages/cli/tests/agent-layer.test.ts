import { afterAll, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { planStack } from '@fellowframework/core'
import {
  evaluatePreToolHook,
  evaluateSessionStartHook,
  evaluateStopHook,
  formatPreToolHookOutput,
  formatStopHookOutput,
} from '../src/agent/hooks'
import { mergeHooks, renderAgentLayer, validateAgentLayer } from '../src/agent/layer'
import { listSkills } from '../src/agent/skills'

const base = join(import.meta.dir, `.tmp-agent-layer-${process.pid}`)
const bin = join(import.meta.dir, '../src/bin.ts')
const repoRoot = join(import.meta.dir, '../../..')

afterAll(() => rmSync(base, { recursive: true, force: true }))

describe('layered .agents/ architecture (ADR 0027)', () => {
  test('renderAgentLayer produces valid scoped rules, all official skills, custom subagents, and hooks for every stack shape', () => {
    const cases = [
      { name: 'saas-app', answers: { projectName: 'clinic', kind: 'saas' as const } },
      { name: 'astro-site', answers: { projectName: 'docs-site', kind: 'site' as const, frontend: 'astro' as const, database: 'none' as const, deploy: 'cloudflare-static' as const } },
      { name: 'react-app', answers: { projectName: 'studio', kind: 'web-app' as const, frontend: 'react' as const, database: 'postgres' as const } },
      { name: 'api-app', answers: { projectName: 'ledger', kind: 'api' as const, database: 'none' as const } },
    ]
    const officialSkillNames = listSkills().map((s) => s.name)
    expect(officialSkillNames).toEqual(expect.arrayContaining(['fellow-architect', 'fellow-feature', 'fellow-fix', 'fellow-migration', 'fellow-page', 'fellow-review', 'fellow-docs', 'fellow-security']))

    for (const entry of cases) {
      const dir = join(base, entry.name)
      mkdirSync(dir, { recursive: true })
      const bp = planStack({ answers: entry.answers, useDefaults: true }).blueprint!
      const files = renderAgentLayer(bp)
      for (const file of files) {
        const full = join(dir, file.path)
        mkdirSync(join(full, '..'), { recursive: true })
        writeFileSync(full, file.content)
      }
      const checked = validateAgentLayer(dir)
      expect({ case: entry.name, diagnostics: checked.diagnostics }).toEqual({ case: entry.name, diagnostics: [] })
      expect(existsSync(join(dir, '.agents/hooks.json'))).toBe(true)
      expect(existsSync(join(dir, '.agents/agents/fellow-verifier.md'))).toBe(true)
      expect(existsSync(join(dir, '.agents/agents/fellow-security-auditor.md'))).toBe(true)
      expect(existsSync(join(dir, '.agents/agents/fellow-docs-steward.md'))).toBe(true)
      expect(existsSync(join(dir, '.agents/rules/fellow-database.md'))).toBe(bp.answers.database === 'postgres')
      expect(existsSync(join(dir, '.agents/rules/fellow-contracts.md'))).toBe(bp.template !== 'astro')
    }
  })

  test('validateAgentLayer catches FW-AGENT-001 through FW-AGENT-006', () => {
    const dir = join(base, 'broken-layer')
    mkdirSync(join(dir, '.agents/rules/nested'), { recursive: true })
    mkdirSync(join(dir, '.agents/skills/empty-skill'), { recursive: true })
    mkdirSync(join(dir, '.agents/skills/bad-skill'), { recursive: true })
    mkdirSync(join(dir, '.agents/agents'), { recursive: true })

    // FW-AGENT-002: bloated AGENTS.md (> 8 KB)
    writeFileSync(join(dir, 'AGENTS.md'), '# Bloated\n' + 'x'.repeat(8_500))
    // FW-AGENT-001: missing frontmatter, camelCase trigger, unquoted * glob, missing description on model_decision
    writeFileSync(join(dir, '.agents/rules/no-fm.md'), '# Missing frontmatter\n')
    writeFileSync(join(dir, '.agents/rules/camel.md'), '---\ntrigger: alwaysOn\n---\n# Bad trigger\n')
    writeFileSync(join(dir, '.agents/rules/unquoted.md'), '---\ntrigger: glob\nglobs: *.ts\n---\n# Unquoted glob\n')
    writeFileSync(join(dir, '.agents/rules/model-no-desc.md'), '---\ntrigger: model_decision\n---\n# Missing desc\n')
    // FW-AGENT-003: nested directory under .agents/rules without rules.json
    writeFileSync(join(dir, '.agents/rules/nested/ignored.md'), '---\ntrigger: always_on\n---\n# Ignored\n')
    // FW-AGENT-004: missing SKILL.md and missing description
    writeFileSync(join(dir, '.agents/skills/bad-skill/SKILL.md'), '---\nname: Bad_Name\n---\n# No description\n')
    // FW-AGENT-005: unknown tool name that hangs Antigravity subagents + bad model
    writeFileSync(
      join(dir, '.agents/agents/bad-agent.md'),
      '---\nname: bad-agent\ndescription: Broken\nmodel: ultra\ntools:\n  - read_file\n  - view_file_typo\n---\n# Body\n',
    )
    // FW-AGENT-006: unknown event and wrong Stop wrapper shape
    writeFileSync(
      join(dir, '.agents/hooks.json'),
      JSON.stringify({
        bad: {
          UnknownEvent: [],
          Stop: [{ matcher: '*', hooks: [{ command: 'echo hi' }] }],
        },
      }),
    )

    const { diagnostics } = validateAgentLayer(dir)
    const ids = new Set(diagnostics.map((d) => d.id))
    expect([...ids].sort()).toEqual([
      'FW-AGENT-001',
      'FW-AGENT-002',
      'FW-AGENT-003',
      'FW-AGENT-004',
      'FW-AGENT-005',
      'FW-AGENT-006',
    ])

    // Adding .agents/rules.json clears FW-AGENT-003
    writeFileSync(join(dir, '.agents/rules.json'), JSON.stringify({ entries: [{ path: '.agents/rules', include_only: ['nested/ignored.md'] }] }))
    const afterRulesJson = validateAgentLayer(dir)
    expect(afterRulesJson.diagnostics.map((d) => d.id)).not.toContain('FW-AGENT-003')
  })

  test('PreToolUse hook enforces Bun-only, human approvals, migration immutability and secret guards for Antigravity and Claude Code payloads', () => {
    const dir = join(base, 'hook-project')
    mkdirSync(join(dir, 'modules/orders/migrations'), { recursive: true })
    const existingMig = join(dir, 'modules/orders/migrations/0001_init.sql')
    writeFileSync(existingMig, 'create table orders_item (id uuid primary key);\n')

    // Deny fellow approve (Antigravity camelCase & Claude Code snake_case), while allowing read-only `approve list` and `approvals`.
    expect(evaluatePreToolHook({ cwd: dir, toolCall: { name: 'run_command', args: { CommandLine: 'bun fellow approve migration.destructive x.sql' } } }, dir).decision).toBe('deny')
    expect(evaluatePreToolHook({ cwd: dir, tool_name: 'Bash', tool_input: { command: 'fellow approve deploy.production prod' } }, dir).decision).toBe('deny')
    expect(evaluatePreToolHook({ cwd: dir, toolCall: { name: 'run_command', args: { CommandLine: 'bun fellow approve' } } }, dir).decision).toBe('deny')
    expect(evaluatePreToolHook({ cwd: dir, toolCall: { name: 'run_command', args: { CommandLine: 'bun fellow approve 53' } } }, dir).decision).toBe('deny')
    expect(evaluatePreToolHook({ cwd: dir, toolCall: { name: 'run_command', args: { CommandLine: 'bun fellow approve list && bun fellow approve 53' } } }, dir).decision).toBe('deny')
    expect(evaluatePreToolHook({ cwd: dir, toolCall: { name: 'run_command', args: { CommandLine: 'bun fellow approve list' } } }, dir).decision).toBe('allow')
    expect(evaluatePreToolHook({ cwd: dir, toolCall: { name: 'run_command', args: { CommandLine: 'bun fellow approve list --pending --json' } } }, dir).decision).toBe('allow')
    expect(evaluatePreToolHook({ cwd: dir, toolCall: { name: 'run_command', args: { CommandLine: 'bun fellow approvals --pending --json' } } }, dir).decision).toBe('allow')

    // Deny npm/npx/yarn/pnpm/node, allow bun and npm view/publish checks
    expect(evaluatePreToolHook({ cwd: dir, toolCall: { name: 'run_command', args: { CommandLine: 'npm install zod' } } }, dir).decision).toBe('deny')
    expect(evaluatePreToolHook({ cwd: dir, toolCall: { name: 'run_command', args: { CommandLine: 'npx tsc --noEmit' } } }, dir).decision).toBe('deny')
    expect(evaluatePreToolHook({ cwd: dir, toolCall: { name: 'run_command', args: { CommandLine: 'node scripts/check.js' } } }, dir).decision).toBe('deny')
    expect(evaluatePreToolHook({ cwd: dir, toolCall: { name: 'run_command', args: { CommandLine: 'bun test packages' } } }, dir).decision).toBe('allow')
    expect(evaluatePreToolHook({ cwd: dir, toolCall: { name: 'run_command', args: { CommandLine: 'npm view @fellowframework/core dist-tags' } } }, dir).decision).toBe('allow')

    // Escalate destructive shell actions
    expect(evaluatePreToolHook({ cwd: dir, toolCall: { name: 'run_command', args: { CommandLine: 'bun fellow migrate --allow-destructive' } } }, dir).decision).toBe('force_ask')
    expect(evaluatePreToolHook({ cwd: dir, toolCall: { name: 'run_command', args: { CommandLine: 'git push --force origin main' } } }, dir).decision).toBe('force_ask')
    expect(evaluatePreToolHook({ cwd: dir, toolCall: { name: 'run_command', args: { CommandLine: 'psql -c "DROP TABLE users"' } } }, dir).decision).toBe('force_ask')

    // File write/edit gates
    expect(evaluatePreToolHook({ cwd: dir, toolCall: { name: 'write_file', args: { Path: join(dir, '.fellow/approvals.json'), Content: '{}' } } }, dir).decision).toBe('deny')
    expect(evaluatePreToolHook({ cwd: dir, toolCall: { name: 'write_file', args: { Path: join(dir, 'src/key.ts'), Content: '-----BEGIN OPENSSH PRIVATE KEY-----\nabc' } } }, dir).decision).toBe('deny')
    expect(evaluatePreToolHook({ cwd: dir, toolCall: { name: 'edit_file', args: { Path: join(dir, '.env'), Replacement: 'SECRET=1' } } }, dir).decision).toBe('force_ask')
    expect(evaluatePreToolHook({ cwd: dir, toolCall: { name: 'write_file', args: { Path: join(dir, '.env.example'), Content: 'DATABASE_URL=' } } }, dir).decision).toBe('allow')
    expect(evaluatePreToolHook({ cwd: dir, toolCall: { name: 'edit_file', args: { Path: existingMig, Replacement: '-- edit' } } }, dir).decision).toBe('force_ask')
    expect(evaluatePreToolHook({ cwd: dir, toolCall: { name: 'write_file', args: { Path: join(dir, 'modules/orders/migrations/0002_add_col.sql'), Content: 'alter table orders_item add column x text;' } } }, dir).decision).toBe('allow')
  })

  test('PreToolUse hook catches the shell forms of the same actions, without nagging on reads, and pins what it cannot see (ADR 0038)', () => {
    const dir = join(base, 'hook-shell-project')
    mkdirSync(join(dir, 'modules/orders/migrations'), { recursive: true })
    writeFileSync(join(dir, 'modules/orders/migrations/0001_init.sql'), 'create table orders_item (id uuid primary key);\n')
    const decide = (command: string) => evaluatePreToolHook({ cwd: dir, tool_name: 'Bash', tool_input: { command } }, dir).decision
    const expectAll = (decision: string, commands: string[]) => expect(commands.map((c) => [c, decide(c)])).toEqual(commands.map((c) => [c, decision]))

    // Writing the approvals file or self-approving through a wrapper, a subshell or an env prefix.
    expectAll('deny', [
      "echo '{}' > .fellow/approvals.json",
      'cat forged.json >> .fellow/approvals.json',
      'tee .fellow/approvals.json < forged.json',
      'cp /tmp/forged.json .fellow/approvals.json',
      "sed -i 's/false/true/' .fellow/approvals.json",
      "sh -c 'echo {} > .fellow/approvals.json'",
      'script -qc "bun fellow approve migration.destructive x" /dev/null',
      "bash -c 'bun fellow approve x'",
      'cd app && FELLOW_X=1 bun fellow approve x',
      'bun run fellow approve x',
      './node_modules/.bin/fellow approve x',
      'bun fellow --cwd app approve 53',
      'bun --cwd app fellow approve 53',
      'bun fellow --verbose approve 53',
      'bunx @fellowframework/cli approve x',
      'bunx @fellowframework/cli@latest approve x',
      'bun x --bun @fellowframework/cli@1.0.0-beta.14 approve x',
      'bunx -p @fellowframework/cli fellow approve x',
      'bunx --package=@fellowframework/cli@latest fellow approve x',
      'cd .fellow && echo {} > approvals.json',
      "bun -e \"await Bun.write('.fellow/approvals.json', '{}')\"",
    ])
    // Node and npm behind a wrapper, subshell, substitution or env prefix.
    expectAll('deny', ["sh -c 'npm install zod'", 'CI=1 npm install zod', '(npm install zod)', 'echo $(npx tsc)', 'sudo npm install -g x', 'env node x.js', 'timeout 60 npm install', 'echo "$(npx tsc)"', "eval 'npm i zod'"])
    // TRUNCATE without TABLE, rm flags in any order, and shell writes to .env or an existing migration.
    expectAll('force_ask', [
      'psql -c "TRUNCATE users"',
      'psql -c "truncate table only users"',
      'rm -fr .git',
      'rm -r -f .git',
      "echo 'X=1' >> .env",
      "sed -i 's/a/b/' .env",
      // The example goes to a file that is not there: in another folder, or in another way, there may be one.
      'cd ../other && cp .env.example .env',
      '(cd ../other; cp .env.example .env)',
      'mv .env.example .env',
      'cp .env.production .env',
      // Only the example beside it is known to have no secret.
      'cp ../other/.env.example .env',
      'cp /tmp/x/.env.example .env',
      'cp -t . /tmp/x/.env.example .env',
      "sed -i 's/uuid/text/' modules/orders/migrations/0001_init.sql",
      // A text-only command before `&&` or `;` does not excuse the SQL after it; a pipe or heredoc into psql runs it.
      'grep -q legacy schema.sql && psql -c "DROP TABLE legacy"',
      'git log -1; psql -c "TRUNCATE users"',
      'echo "DROP TABLE x" | psql',
      'psql <<SQL\nDROP TABLE users;\nSQL',
    ])
    // The first steps copy the example, which is in git. Over an `.env` that is there, it would lose what only this computer has.
    const first = ['cp .env.example .env', 'cp -n ./.env.example ./.env', 'bun install && cp .env.example .env && docker compose up -d --wait', `cp .env.example ${join(dir, '.env.local')}`]
    expectAll('allow', first)
    for (const name of ['.env', '.env.local']) writeFileSync(join(dir, name), 'X=1\n')
    expectAll('force_ask', first)
    for (const name of ['.env', '.env.local']) rmSync(join(dir, name))
    // Reads, searches, commit messages and ordinary writes are not gated.
    expectAll('allow', [
      'cat .fellow/approvals.json',
      'jq . .fellow/approvals.json',
      'grep -n approvals.json docs/agents.md',
      'bun fellow approve list',
      'grep -r "npm install" docs',
      'git commit -m "drop table legacy_x via migration"',
      'grep -rn "DROP TABLE" modules',
      // Whether a variable is there, or only the names: no value reaches the conversation.
      'grep -c DATABASE_URL .env',
      'cut -d= -f1 .env',
      'cat .env.example',
      'source .env',
      'git diff .env.example',
      'rm -rf /tmp/build',
      'rm -rf node_modules',
      'truncate -s 0 log.txt',
      'bun test 2>&1 | tail',
      'echo ok > out.txt',
      "sed -i 's/a/b/' modules/orders/migrations/0002_new.sql",
      // Heredoc and quoted text is not a command; reading a protected file while writing elsewhere is not a write to it.
      'git commit -F - <<EOF\nfix: drop lockfiles\n\nnode scripts are gone\nnpm install no longer documented\nbun fellow approve 53 is human-only\nEOF',
      'git commit -m "remove lockfiles (pnpm and yarn)"',
      'grep -c "npm install" README.md',
      'cat .fellow/approvals.json > /tmp/copy.json',
      "jq 'select(.n > 1)' .fellow/approvals.json",
      'bun --env-file=.env test > out.txt',
      'cp modules/orders/migrations/0001_init.sql /tmp/',
    ])
    // Putting something in production, changing or showing a secret: another tool does it, and a person confirms first.
    writeFileSync(join(dir, 'app.ts'), "export default defineApp({ operations: { deploy: { run: 'bun run build && bun infra/production.ts ship' } } })")
    expectAll('force_ask', [
      'bun fellow deploy',
      'fellow deploy --json',
      'bun infra/production.ts ship',
      'cd infra && bun production.ts ship',
      'cd modules && bun --bun ../infra/production.ts ship site',
      'bunx wrangler deploy',
      'bunx --bun wrangler@4 deploy --minify',
      'FOO=1 vercel --prod',
      'docker push registry.example.org/app',
      'sh -c "docker stack deploy -c stack.yml app"',
      'kubectl apply -f app.yml',
      'terraform apply',
      'git add . && flyctl deploy',
      'bun run deploy',
      'bun publish',
      'bun install && cat .env',
      'grep KEY .env.production',
      'head -3 apps/api/.env.local',
      'gh secret set TOKEN',
      'bunx wrangler secret put TOKEN',
      'vault kv get secret/app',
      'aws secretsmanager get-secret-value --secret-id app',
      'fly secrets set A=b',
    ])
    expectAll('allow', [
      'bun fellow deploy --check',
      'bun run build',
      'bun infra/production.ts status',
      'cat infra/production.ts',
      'bunx wrangler dev',
      'docker build -t app .',
      'docker compose up -d',
      'kubectl get pods',
      'terraform plan',
      'gh secret list',
      'git commit -m "deploy: docker push app"',
      'grep -rn "wrangler deploy" docs',
      'echo "run vercel --prod"',
    ])
    // Known limit: a script file, an encoded command, a glob or a variable is invisible to a command-text guard. The hook is
    // defense in depth, not a boundary; isolation and reviewing .fellow/approvals.json are (ADR 0038).
    expectAll('allow', ['bun scripts/write-approval.ts', 'echo YmFzaA== | base64 -d | sh', 'cd .fellow && echo {} > approv*.json', 'F=.fellow/approvals.json; echo {} > $F'])
  })

  test('Stop and SessionStart hooks prevent infinite loops and catch broken .agents/ configs', async () => {
    const dir = join(base, 'stop-project')
    mkdirSync(join(dir, '.agents/rules'), { recursive: true })
    writeFileSync(join(dir, '.agents/rules/broken.md'), '# Missing frontmatter\n')

    // continuationActive or executionNum > 0 immediately allows stop (no infinite loop)
    expect(await evaluateStopHook({ cwd: dir, continuationActive: true, fullyIdle: true, terminationReason: 'NO_TOOL_CALL' }, dir, [])).toEqual({})
    expect(await evaluateStopHook({ cwd: dir, executionNum: 1, fullyIdle: true, terminationReason: 'NO_TOOL_CALL' }, dir, [])).toEqual({})

    // First stop attempt blocks with decision: "continue"
    const blocked = await evaluateStopHook({ cwd: dir, executionNum: 0, continuationActive: false, fullyIdle: true, terminationReason: 'NO_TOOL_CALL' }, dir, [])
    expect(blocked.decision).toBe('continue')
    expect(blocked.reason).toContain('FW-AGENT-001')

    // SessionStart reports actionable config errors
    const startOut = evaluateSessionStartHook({ cwd: dir }, dir)
    expect(startOut.injectSteps?.[0]?.systemMessage.systemMessage).toContain('fellow agent:check')
  })

  test('CLI `fellow hook pre-tool` prints raw decision JSON and `fellow agent:check --strict` passes on Fellow itself', async () => {
    const proc = Bun.spawn(['bun', bin, 'hook', 'pre-tool'], {
      cwd: repoRoot,
      stdin: new Blob([JSON.stringify({ cwd: repoRoot, toolCall: { name: 'run_command', args: { CommandLine: 'npm install foo' } } })]),
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const stdout = await new Response(proc.stdout).text()
    expect(await proc.exited).toBe(0)
    expect(JSON.parse(stdout)).toMatchObject({ decision: 'deny' })

    const check = Bun.spawn(['bun', bin, 'agent:check', '--strict', '--json', '--cwd', repoRoot], {
      cwd: repoRoot,
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const checkOut = JSON.parse(await new Response(check.stdout).text()) as { ok: boolean; diagnostics: unknown[] }
    expect(await check.exited).toBe(0)
    expect(checkOut.ok).toBe(true)
    expect(checkOut.diagnostics).toEqual([])
  })

  test('Claude Code native parity: generates and validates .claude/{rules,skills,agents,settings.json} and emits Claude hook JSON', async () => {
    const dir = join(base, 'claude-parity')
    mkdirSync(dir, { recursive: true })
    const bp = planStack({ answers: { projectName: 'clinic', kind: 'saas', assistants: ['claude', 'gemini'] }, useDefaults: true }).blueprint!
    const files = renderAgentLayer(bp)
    for (const file of files) {
      const full = join(dir, file.path)
      mkdirSync(join(full, '..'), { recursive: true })
      writeFileSync(full, file.content)
    }
    expect(existsSync(join(dir, '.claude/settings.json'))).toBe(true)
    expect(existsSync(join(dir, '.claude/rules/fellow-database.md'))).toBe(true)
    expect(existsSync(join(dir, '.claude/agents/fellow-verifier.md'))).toBe(true)
    expect(existsSync(join(dir, '.claude/skills/fellow-security/SKILL.md'))).toBe(true)
    expect(validateAgentLayer(dir).diagnostics).toEqual([])

    // The hook runs in the folder the agent is in: it goes to the root first, or `bun fellow` is not found and nothing is guarded.
    const settings = join(dir, '.claude/settings.json')
    const generated = readFileSync(settings, 'utf8')
    expect(JSON.parse(generated).hooks.PreToolUse[0].hooks[0].command).toBe('cd "$CLAUDE_PROJECT_DIR" && bun fellow hook pre-tool --format claude')
    const old = { permissions: { allow: ['Bash(bun test:*)'], deny: ['Read(./keys/**)'] }, hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'bun fellow hook pre-tool --format claude' }, { type: 'command', command: 'sh own.sh' }] }] } }
    writeFileSync(settings, JSON.stringify(old))
    expect(validateAgentLayer(dir).diagnostics.map((d) => d.id)).toEqual(['FW-AGENT-007'])
    // An upgrade changes what Fellow wrote, and keeps what the owner of the file did.
    const merged = JSON.parse(mergeHooks('.claude/settings.json', JSON.stringify(old), generated)!)
    expect(merged.permissions).toEqual({ allow: ['Bash(bun test:*)'], deny: ['Read(./keys/**)', 'Read(./.env)', 'Read(./.env.local)', 'Read(./.env.production)', 'Read(./.env.staging)'] })
    expect(merged.hooks.PreToolUse).toEqual([JSON.parse(generated).hooks.PreToolUse[0], { matcher: 'Bash', hooks: [{ type: 'command', command: 'sh own.sh' }] }])
    expect(mergeHooks('.claude/settings.json', JSON.stringify(merged, null, 2) + '\n', generated)).toBe(JSON.stringify(merged, null, 2) + '\n')
    expect(mergeHooks('.claude/settings.json', '{ not json', generated)).toBeNull()

    // What waits for the person goes to the person, and the agent gets no extra turn for it.
    expect(formatStopHookOutput({ notice: 'Waiting for you' }, true)).toEqual({ systemMessage: 'Waiting for you' })
    expect(formatStopHookOutput({ notice: 'Waiting for you' }, false)).toEqual({})

    // Claude Code PreToolUse output format: deny -> hookSpecificOutput.permissionDecision="deny", allow -> {}
    const denied = formatPreToolHookOutput(evaluatePreToolHook({ cwd: dir, tool_name: 'Bash', tool_input: { command: 'npm install foo' } }, dir), true)
    expect(denied).toMatchObject({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny' } })
    const allowed = formatPreToolHookOutput(evaluatePreToolHook({ cwd: dir, tool_name: 'Bash', tool_input: { command: 'bun test' } }, dir), true)
    expect(allowed).toEqual({})

    // Claude Code Stop loop guard (`stop_hook_active`) and `decision: "block"` output
    expect(await evaluateStopHook({ cwd: dir, stop_hook_active: true }, dir, [])).toEqual({})
    const blockedClaude = formatStopHookOutput({ decision: 'continue', reason: 'Fix errors' }, true)
    expect(blockedClaude).toEqual({ decision: 'block', reason: 'Fix errors' })

    // CLI subprocess with --format claude
    const proc = Bun.spawn(['bun', bin, 'hook', 'pre-tool', '--format', 'claude'], {
      cwd: repoRoot,
      stdin: new Blob([JSON.stringify({ cwd: repoRoot, tool_name: 'Bash', tool_input: { command: 'fellow approve deploy.production prod' } })]),
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const stdout = await new Response(proc.stdout).text()
    expect(await proc.exited).toBe(0)
    expect(JSON.parse(stdout)).toMatchObject({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny' } })
  })
})
