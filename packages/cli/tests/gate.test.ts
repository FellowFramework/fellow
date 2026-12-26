import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { loadProject } from '@fellowframework/core/project'
import { evaluateStopHook } from '../src/agent/hooks'
import { asksForGate, mergeHooks } from '../src/agent/layer'
import { whatIsOff } from '../src/off'

// The turns of an agent in a new application without a database, with the commands that its `.claude/settings.json` has.
const app = join(import.meta.dir, `.tmp-gate-${process.pid}`)
const bin = join(import.meta.dir, '../src/bin.ts')
const PRICE = 'modules/health/services/price.ts'
const env = { ...process.env, FELLOW_NO_LOG: '1', DATABASE_URL: undefined, FELLOW_MIGRATE_DATABASE_URL: undefined, FELLOW_HOOK_SKIP_STOP: undefined }

async function run(command: string[], cwd: string, stdin = '') {
  const child = Bun.spawn(command, { cwd, stdin: new Blob([stdin]), stdout: 'pipe', stderr: 'pipe', env: { ...env, CLAUDE_PROJECT_DIR: app } })
  const stdout = await new Response(child.stdout).text()
  return { exitCode: await child.exited, stdout }
}
const git = (...args: string[]) => Bun.spawnSync(['git', '-c', 'user.name=a', '-c', 'user.email=a@example.com', ...args], { cwd: app })
const settings = (dir = app) => JSON.parse(readFileSync(join(dir, '.claude/settings.json'), 'utf8')) as { hooks: Record<string, { hooks: { command: string; timeout: number }[] }[]> }
const write = (file: string, text: string) => {
  mkdirSync(join(app, file, '..'), { recursive: true })
  writeFileSync(join(app, file), text)
}

/** Runs the hook as Claude Code does: the command of the file, in a shell, with the event on stdin. */
async function hook(event: 'SessionStart' | 'Stop', payload: Record<string, unknown> = {}, change = (command: string) => command) {
  const { command } = settings().hooks[event]![0]!.hooks[0]!
  const { exitCode, stdout } = await run(['bash', '-c', change(command.replace('bun fellow', `'${process.execPath}' --no-env-file '${bin}'`))], join(app, 'modules'), JSON.stringify({ hook_event_name: event, session_id: 's1', cwd: app, ...payload }))
  expect(exitCode).toBe(0)
  return JSON.parse(stdout) as { decision?: string; reason?: string; systemMessage?: string }
}
const again = { stop_hook_active: true }

beforeAll(async () => {
  expect((await run([process.execPath, '--no-env-file', bin, 'new', 'gate', '--stack', '{"kind":"api","database":"none","assistants":["claude"]}', '--workspace', '--dir', app, '--json'], import.meta.dir)).exitCode).toBe(0)
  // What `bun install` would leave: `examples/records` has the same dependencies.
  symlinkSync(join(import.meta.dir, '../../../examples/records/node_modules'), join(app, 'node_modules'), 'dir')
  git('init', '-q')
  git('add', '-A')
  git('commit', '-qm', 'start')
  await hook('SessionStart')
}, 60_000)
afterAll(() => rmSync(app, { recursive: true, force: true }))

describe('before an agent ends', () => {
  test('a turn that changed nothing waits for nothing', async () => {
    expect(await hook('Stop')).toEqual({})
    // What the hook remembers stays out of git, whatever the application ignores.
    expect(git('status', '--porcelain').stdout.toString()).toBe('')
  })

  test('what does not pass goes back to the agent, once for the same content, and then the person is told', async () => {
    write(PRICE, 'export const priceOf = (cents: number): string => cents / 100\n')
    const refused = await hook('Stop')
    expect(refused).toMatchObject({ decision: 'block', reason: expect.stringContaining(`[TS2322] ${PRICE}:1: Type 'number' is not assignable to type 'string'.`) })
    expect(refused.reason).not.toContain('not changed since')

    // Another attempt, still wrong: back again. The same one: the person decides.
    write(PRICE, 'export const priceOf = (cents: number): string => cents / 1000\n')
    expect((await hook('Stop', again)).decision).toBe('block')
    expect(await hook('Stop', again)).toEqual({ systemMessage: expect.stringContaining(`The agent ended, and what it left does not pass:\n- [TS2322] ${PRICE}:1`) })
    expect(await hook('Stop')).toEqual({ systemMessage: 'What this session left does not pass yet: `bun fellow check --strict --tests`.' })
  }, 60_000)

  test('the tests of what changed run, and what passed is not checked twice', async () => {
    write(PRICE, 'export const priceOf = (cents: number): string => (cents / 100).toFixed(2)\n')
    write('modules/health/tests/price.test.ts', "import { expect, test } from 'bun:test'\nimport { priceOf } from '../services/price'\n\ntest('a price has two places', () => expect(priceOf(1050)).toBe('10.5'))\n")
    expect(await hook('Stop')).toMatchObject({ decision: 'block', reason: expect.stringContaining('Test failed: a price has two places') })

    write('modules/health/tests/price.test.ts', "import { expect, test } from 'bun:test'\nimport { priceOf } from '../services/price'\n\ntest('a price has two places', () => expect(priceOf(1050)).toBe('10.50'))\n")
    const passed = await hook('Stop', again)
    expect(passed).toEqual({ systemMessage: 'Fellow checked what changed, and it passes: architecture, types and linter, 3 test(s), 1 route(s) called with drawn values.' })
    expect(await hook('Stop')).toEqual({})

    // The agent ran the check of the project by itself: the hook does not run it again.
    write(PRICE, '/** Two places. */\nexport const priceOf = (cents: number): string => (cents / 100).toFixed(2)\n')
    expect((await run([process.execPath, '--no-env-file', bin, 'check', '--strict', '--tests', '--json', '--cwd', app], app)).exitCode).toBe(0)
    expect(await hook('Stop')).toEqual({})
  }, 90_000)

  test('a commit made in the session is checked, and what was there before is not of the agent', async () => {
    const other = (value: string) => write('modules/health/tests/other.test.ts', `import { expect, test } from 'bun:test'\n\ntest('other', () => {\n  const text: string = ${value}\n  expect(text).toBeDefined()\n})\n`)
    other('1')
    git('add', '-A')
    git('commit', '-qm', 'somebody else')
    await hook('SessionStart', { session_id: 's2' })
    expect(await hook('Stop', { session_id: 's2' })).toEqual({})
    write(PRICE, 'export const priceOf = (cents: number): string => (cents / 100).toFixed(3)\n')
    git('commit', '-qam', 'the agent')
    const { reason } = await hook('Stop', { session_id: 's2' })
    expect(reason).toContain('[TS2322] modules/health/tests/other.test.ts:4 (not changed since this session began)')
    expect(reason).toContain('What you did not write, or an answer that you need first: say it and end.')
    other("'1'")
    // Only the tests of the module that changed since the session began, commits included.
    expect((await hook('Stop', { session_id: 's2', ...again })).reason).toContain('Test failed: a price has two places')
    write(PRICE, 'export const priceOf = (cents: number): string => (cents / 100).toFixed(2)\n')
    expect((await hook('Stop', { session_id: 's2', ...again })).systemMessage).toContain('it passes')
  }, 90_000)

  test('it waits for the subagents, and says when there was no time', async () => {
    write(PRICE, '// Two places.\nexport const priceOf = (cents: number): string => (cents / 100).toFixed(2)\n')
    expect(await hook('Stop', { background_tasks: [{ type: 'subagent', status: 'running' }] })).toEqual({})
    expect((await hook('Stop', { background_tasks: [{ type: 'shell', status: 'running', command: 'bun fellow dev' }] })).systemMessage).toContain('it passes')

    // A test that does not end is running when the time is over: the hook answers, and leaves nothing behind.
    const marker = `slow-${process.pid}`
    write('modules/health/tests/slow.test.ts', `import { expect, test } from 'bun:test'\n\ntest('${marker}', async () => {\n  await Bun.write('.fellow/local/${marker}', String(process.pid))\n  await Bun.sleep(60_000)\n  expect(1).toBe(1)\n}, 90_000)\n`)
    const limit = process.env.CI ? 25 : 6
    const started = performance.now()
    const short = (command: string) => command.replace('--check', `--check --limit ${limit}`)
    expect(await hook('Stop', {}, short)).toEqual({ decision: 'block', reason: `The check of what changed takes more than ${limit} s, and this hook does not wait longer. Run \`bun fellow check --strict --tests\`, fix what it finds, and end after it passes.` })
    expect(performance.now() - started).toBeLessThan((limit + 5) * 1000)
    const pid = Number(readFileSync(join(app, '.fellow/local', marker), 'utf8'))
    const alive = () => {
      try {
        return process.kill(pid, 0)
      } catch {
        return false
      }
    }
    // The system takes a moment to forget a process that was killed.
    for (let attempt = 0; attempt < 40 && alive(); attempt++) await Bun.sleep(50)
    expect(alive()).toBe(false)
    expect(await hook('Stop', again, short)).toEqual({ systemMessage: expect.stringContaining('before you use what the agent left') })
    rmSync(join(app, 'modules/health/tests/slow.test.ts'))
  }, 60_000)

  test('what Fellow keeps in git is part of the change', async () => {
    const approvals = readFileSync(join(app, '.fellow/approvals.json'), 'utf8')
    write('.fellow/approvals.json', '[]\n')
    expect(await hook('Stop')).toMatchObject({ decision: 'block', reason: expect.stringContaining('nobody approved it yet') })
    write('.fellow/approvals.json', approvals)
  }, 60_000)

  test('what breaks the hook is said, and lets the agent end', async () => {
    write(PRICE, '/* Two places. */\nexport const priceOf = (cents: number): string => (cents / 100).toFixed(2)\n')
    const commands = null as never // A defect of Fellow itself, in the middle of the work.
    expect(await evaluateStopHook({ cwd: app, session_id: 's1' }, app, commands, { limit: 30 })).toEqual({ notice: expect.stringMatching(/^Fellow could not check what this session left: .+ Run `bun fellow check` before you use it\.$/) })
  }, 60_000)

  test('the Evidence Report of the task that is going on is written', async () => {
    const { data } = JSON.parse((await run([process.execPath, '--no-env-file', bin, 'task:new', 'Prices with a sign', '--json', '--cwd', app], app)).stdout) as { data: { id: string } }
    write(PRICE, 'export const priceOf = (cents: number): string => `$${(cents / 100).toFixed(2)}`\n')
    write('modules/health/tests/price.test.ts', "import { expect, test } from 'bun:test'\nimport { priceOf } from '../services/price'\n\ntest('a price has a sign', () => expect(priceOf(1050)).toBe('$10.50'))\n")
    const { systemMessage } = await hook('Stop')
    const report = `.fellow/tasks/${data.id}/evidence.md`
    // The plan is empty: that is for the person to know, and does not send the agent back.
    expect(systemMessage).toContain(`Evidence Report of ${data.id}, incomplete: ${report}. The task plan is invalid or incomplete.`)
    expect(existsSync(join(app, report))).toBe(true)
    expect(await hook('Stop')).toEqual({})
  }, 60_000)
})

describe('who has it', () => {
  test('a new project; one that exists keeps what it had, and is told how to turn it on', async () => {
    const [stop] = settings().hooks.Stop!
    expect(stop!.hooks[0]).toMatchObject({ command: expect.stringContaining('hook stop --check --format claude'), timeout: 300 })
    expect((await whatIsOff(await loadProject(app))).map(({ id }) => id)).not.toContain('gate')

    const generated = readFileSync(join(app, '.claude/settings.json'), 'utf8')
    const before = JSON.stringify({
      hooks: {
        Stop: [{ hooks: [{ type: 'command', command: 'cd "$CLAUDE_PROJECT_DIR" && bun fellow hook stop --format claude', timeout: 60 }] }, { hooks: [{ type: 'command', command: './mine.sh' }] }],
      },
    })
    writeFileSync(join(app, '.claude/settings.json'), before)
    expect((await whatIsOff(await loadProject(app))).find(({ id }) => id === 'gate')?.how).toContain('fellow agent:setup --gate')
    const setup = JSON.parse((await run([process.execPath, '--no-env-file', bin, 'agent:setup', '--gate', '--json', '--cwd', app], app)).stdout) as { data: { steps: { path: string; action: string }[] } }
    expect(setup.data.steps.filter(({ action }) => action !== 'unchanged').map(({ path }) => path)).toEqual(['.claude/settings.json'])
    expect(settings().hooks.SessionStart).toHaveLength(1)
    expect(settings().hooks.Stop!.map(({ hooks }) => hooks[0]!.command)).toEqual([stop!.hooks[0]!.command, './mine.sh'])

    // An upgrade brings the new form of the command, and keeps how the application asks for it.
    const own = generated.replace('--check', '--check --limit 600').replace('"timeout": 300', '"timeout": 660')
    const merged = JSON.parse(mergeHooks('.claude/settings.json', own.replace('cd \\"$CLAUDE_PROJECT_DIR\\" && ', ''), generated)!) as ReturnType<typeof settings>
    expect(merged.hooks.Stop![0]!.hooks[0]).toMatchObject({ command: 'cd "$CLAUDE_PROJECT_DIR" && bun fellow hook stop --check --limit 600 --format claude', timeout: 660 })
    expect(asksForGate('bun fellow hook stop --format claude')).toBe(false)
  }, 60_000)
})
