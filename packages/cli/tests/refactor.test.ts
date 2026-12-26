import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { Diagnostic } from '@fellowframework/core'

const bin = join(import.meta.dir, '../src/bin.ts')
// Inside this repository: the compiler and the framework are found from here.
const root = join(import.meta.dir, `.tmp-refactor-${process.pid}`)
const FILES: Record<string, string> = {
  'package.json': '{ "name": "refactor", "type": "module" }',
  'tsconfig.json': JSON.stringify({ compilerOptions: { target: 'ESNext', module: 'Preserve', moduleResolution: 'bundler', strict: true, noEmit: true, skipLibCheck: true, allowImportingTsExtensions: true, types: [], paths: { '~/*': ['./*'] } }, include: ['modules'] }),
  'modules/shop/module.ts': "export default { id: 'shop', version: '0.1.0', name: 'Shop', fellow: '*', dependencies: {}, permissions: {} }\n",
  'modules/shop/services/price.ts': 'export const TAX = 2\nexport interface Price {\n  cents: number\n}\n/** The total of an order. */\nexport function total(prices: Price[]): number {\n  return prices.reduce((sum, { cents }) => sum + cents, 0) * TAX\n}\n',
  'modules/shop/services/order.ts': "import { total, type Price } from './price'\n\nexport const order = (prices: Price[]) => ({ total: total(prices), said: 'total' })\n",
  'modules/shop/services/late.ts': 'export const late = () => total([{ cents: TAX }]) + total([])\n',
  'modules/other/module.ts': "export default { id: 'other', version: '0.1.0', name: 'Other', fellow: '*', dependencies: {}, permissions: {} }\n",
  'modules/other/services/reach.ts': 'export const reach = () => order([])\nexport const unknown = () => nowhere()\n',
}
const write = (files: Record<string, string>) => {
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, file)), { recursive: true })
    writeFileSync(join(root, file), text)
  }
}
const read = (file: string) => readFileSync(join(root, file), 'utf8')
async function fellow(...args: string[]) {
  const child = Bun.spawn([process.execPath, bin, ...args, '--json', '--cwd', root], { stdout: 'pipe', stderr: 'pipe', env: { ...process.env, FELLOW_NO_LOG: '1', DATABASE_URL: '' } })
  return { ...(JSON.parse(await new Response(child.stdout).text()) as { data: Record<string, any>; diagnostics: Diagnostic[] }), exitCode: await child.exited }
}

describe('changes that the compiler makes', () => {
  beforeAll(() => write(FILES))
  afterAll(() => rmSync(root, { recursive: true, force: true }))

  test('a new name reaches every use, and not a property or a text that is written the same', async () => {
    const plan = await fellow('rename', 'modules/shop/services/price.ts', 'total', 'sumOf', '--dry-run')
    expect([plan.exitCode, plan.data.files]).toEqual([0, [{ file: 'modules/shop/services/order.ts', lines: [1, 3] }, { file: 'modules/shop/services/price.ts', lines: [6] }]])
    expect(read('modules/shop/services/order.ts')).toBe(FILES['modules/shop/services/order.ts']!)

    const { exitCode, data } = await fellow('rename', './modules/shop/services/price.ts', 'total', 'sumOf')
    expect(exitCode).toBe(0)
    expect(read('modules/shop/services/order.ts')).toBe("import { sumOf, type Price } from './price'\n\nexport const order = (prices: Price[]) => ({ total: sumOf(prices), said: 'total' })\n")
    expect(read('modules/shop/services/price.ts')).toContain('export function sumOf(prices')
    // What is a text, or the name of something else, is said and left.
    expect(data.mentions).toContainEqual({ file: 'modules/shop/services/order.ts', line: 3 })
    write(FILES)
  }, 30_000)

  test('a member is renamed by its path, and a name that is taken writes nothing', async () => {
    expect((await fellow('rename', 'modules/shop/services/price.ts', 'Price.cents', 'amount')).exitCode).toBe(0)
    expect(read('modules/shop/services/price.ts')).toContain('  amount: number\n}')
    // What was read into a variable keeps the name of the variable.
    expect(read('modules/shop/services/price.ts')).toContain('{ amount: cents }) => sum + cents')
    write(FILES)

    const taken = await fellow('rename', 'modules/shop/services/price.ts', 'total', 'TAX')
    expect([taken.exitCode, taken.data.applied, taken.diagnostics.length]).toEqual([1, false, 2])
    expect(read('modules/shop/services/price.ts')).toBe(FILES['modules/shop/services/price.ts']!)
    expect(await fellow('rename', 'modules/shop/services/price.ts', 'nothing', 'something')).toMatchObject({ exitCode: 1, diagnostics: [{ id: 'FW-ERR-rename.unknown_symbol', message: expect.stringContaining('It declares: TAX, Price, total') }] })
    expect((await fellow('rename', 'modules/shop/services/price.ts', 'total', 'a-b')).exitCode).toBe(2)
  }, 30_000)

  test('a project whose types cannot be read still gets the other fixes', async () => {
    write({ 'tsconfig.json': '{ "compilerOptions": { "strict"', 'modules/shop/services/late.ts': FILES['modules/shop/services/late.ts']! })
    const { exitCode, diagnostics } = await fellow('fix')
    expect([exitCode, diagnostics.filter(({ id }) => id === 'FW-CLI-070')]).toEqual([0, []])
    write(FILES)
  }, 30_000)

  test('the import that is missing is written once, and not the one of the inside of another module', async () => {
    const { data } = await fellow('fix')
    expect(read('modules/shop/services/late.ts')).toBe("import { TAX, total } from './price'\n\nexport const late = () => total([{ cents: TAX }]) + total([])\n")
    expect(read('modules/other/services/reach.ts')).toBe(FILES['modules/other/services/reach.ts']!)
    expect((data.outcomes as { file: string; status: string }[]).filter(({ file }) => file.includes('/services/')).map(({ file, status }) => [file, status])).toEqual([['modules/other/services/reach.ts', 'skipped'], ['modules/shop/services/late.ts', 'fixed']])
  }, 30_000)
})
