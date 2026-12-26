import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { chooseTypeChecker } from '../src/commands'
import { TypeApiUnavailable, hasTypeApi, installedTypeScript, openTypes, typeScriptBin, type TypeService } from '../src/agent/types'

const root = join(import.meta.dir, '../../../examples/records')
const bin = join(import.meta.dir, '../src/bin.ts')
const service = 'modules/records/services/routing.ts'

test('the type checker follows the TypeScript the application installed', () => {
  expect(hasTypeApi('7.1.2')).toBe(true)
  expect(hasTypeApi('7.1.1-rc')).toBe(true)
  expect(hasTypeApi('8.0.0')).toBe(true)
  expect(hasTypeApi('7.0.4')).toBe(false)
  expect(hasTypeApi('5.9.3')).toBe(false)
  expect(hasTypeApi(null)).toBe(false)
  // `bun check` is the default; the application's tsc runs only on request, and only the native compiler.
  expect(chooseTypeChecker('7.1.2', undefined)).toBe('bun')
  expect(chooseTypeChecker('5.9.3', undefined)).toBe('bun')
  expect(chooseTypeChecker(null, undefined)).toBe('bun')
  expect(chooseTypeChecker('7.1.2', 'bun')).toBe('bun')
  expect(chooseTypeChecker('7.1.2', 'tsc')).toBe('tsc')
  expect(chooseTypeChecker('5.9.3', 'tsc')).toBe('bun')
  expect(chooseTypeChecker('7.1.2', 'anything')).toBe('bun')
  // The compiler that runs is the one of the package whose version was read.
  expect(hasTypeApi(installedTypeScript(root))).toBe(true)
  expect(typeScriptBin(root)).toEndWith('typescript/bin/tsc')
})

test('without a project there is a diagnostic, not a crash', async () => {
  const failure = await openTypes(join(import.meta.dir, 'no-such-app')).catch((cause) => cause)
  expect(failure).toBeInstanceOf(TypeApiUnavailable)
  expect((failure as TypeApiUnavailable).diagnostic.id).toBe('FW-ENV-008')
})

describe('type service', () => {
  let types: TypeService
  beforeAll(async () => {
    types = await openTypes(root)
  })
  afterAll(() => types.close())

  test('checks the project, then answers from the open compiler', async () => {
    const first = await types.check()
    expect(first.diagnostics).toEqual([])
    expect(first.files).toBeGreaterThan(50)
    const second = await types.check({ files: [service] })
    expect(second.warm).toBe(true)
    expect(second.diagnostics).toEqual([])
  })

  test('checks contents that are not written, and names what they break in other files', async () => {
    const before = readFileSync(join(root, service), 'utf8')
    const proposed = before.replace('Promise<{ from: string }>', 'Promise<{ from: number }>')
    expect(proposed).not.toBe(before)
    const result = await types.check({ proposed: [{ file: service, text: proposed }] })
    expect(result.proposed).toEqual([service])
    const files = new Set(result.diagnostics.map((diagnostic) => diagnostic.file))
    expect(files.has(service)).toBe(true)
    // The workflow passes `from` on as a string: the edit breaks a file it never touched.
    expect([...files].some((file) => file !== service)).toBe(true)
    expect(result.diagnostics.every((diagnostic) => /^TS\d+$/.test(diagnostic.id) && diagnostic.line! > 0)).toBe(true)
    // A file that does not exist yet is checked against the real project.
    const added = await types.check({ proposed: [{ file: 'modules/records/services/probe-types.ts', text: `import { moveDocument } from './routing'\nexport const wrong: number = moveDocument\n` }] })
    expect(added.diagnostics.map((diagnostic) => diagnostic.file)).toEqual(['modules/records/services/probe-types.ts'])
    // Nothing was written, and the project is clean again.
    expect(readFileSync(join(root, service), 'utf8')).toBe(before)
    expect((await types.check()).diagnostics).toEqual([])
  })

  test('sees files created, changed and deleted between two calls, and answers calls made at once', async () => {
    const first = join(root, 'modules/records/services/zz-types-probe-a.ts')
    const second = join(root, 'modules/records/services/zz-types-probe-b.ts')
    const found = async () => (await types.check()).diagnostics.map((diagnostic) => `${diagnostic.id} ${diagnostic.file}`)
    try {
      writeFileSync(first, 'export const value: number = "x"\n')
      expect(await found()).toEqual(['TS2322 modules/records/services/zz-types-probe-a.ts'])
      writeFileSync(first, 'export const value: number = 1\nexport class Box { size = value }\nexport enum Level { Low, High }\n')
      expect(await found()).toEqual([])
      const kinds = (await types.inspect('modules/records/services/zz-types-probe-a.ts')).symbols.map((symbol) => `${symbol.name}:${symbol.kind}`)
      expect(kinds).toEqual(['value:const', 'Box:class', 'Level:enum'])
      writeFileSync(second, `import { value } from './zz-types-probe-a'\nexport const text: string = value\n`)
      expect(await found()).toEqual(['TS2322 modules/records/services/zz-types-probe-b.ts'])
      // Five calls at once: each gets its own answer, none fails.
      const together = await Promise.all([
        types.check(),
        types.inspect(service, { references: true }),
        types.check({ proposed: [{ file: 'modules/records/services/zz-types-probe-b.ts', text: 'export const text = 1\n' }] }),
        types.inspect('modules/records/routes/documents.create.ts'),
        types.check({ files: ['modules/records/services/zz-types-probe-b.ts'] }),
      ])
      expect([together[0].diagnostics.length, together[1].symbols.length > 0, together[2].diagnostics.length, together[3].symbols[0]!.kind, together[4].diagnostics.length]).toEqual([1, true, 0, 'route', 1])
      // A deleted file leaves the project: the import of it fails, and nothing is reported about the file itself.
      rmSync(first)
      expect(await found()).toEqual(['TS2307 modules/records/services/zz-types-probe-b.ts'])
      rmSync(second)
      expect(await found()).toEqual([])
    } finally {
      rmSync(first, { force: true })
      rmSync(second, { force: true })
    }
  }, 30_000)

  test('inspect resolves signatures, route shapes and references', async () => {
    const { symbols } = await types.inspect(service, { symbol: 'moveDocument', references: true })
    expect(symbols).toHaveLength(1)
    expect(symbols[0]).toMatchObject({ name: 'moveDocument', kind: 'function' })
    expect(symbols[0]!.type).toContain('=> Promise<{ from: string; }>')
    expect(symbols[0]!.doc).toContain('one transaction')
    expect(symbols[0]!.line).toBeGreaterThan(1)
    expect(symbols[0]!.references!.some((reference) => reference.file === 'modules/records/workflows/document-routing.ts' && reference.line > 0)).toBe(true)

    const route = (await types.inspect('modules/records/routes/documents.create.ts')).symbols[0]!
    expect(route.kind).toBe('route')
    expect(route.shapes!.body).toContain('title: string')
    // What the browser gets: the example chose `datesAsText` in app.ts.
    expect(route.shapes!.output).toContain('created_at: string')

    const entity = await types.inspect('modules/records/entities/document.ts')
    expect(entity.symbols.find((symbol) => symbol.name === 'documentSchema')!.shapes!.output).toContain('id: string')
    expect(entity.symbols.find((symbol) => symbol.name === 'Document')).toMatchObject({ kind: 'type' })
  })
})

test('fellow inspect answers and exits (the compiler process is closed)', async () => {
  const child = Bun.spawn(['bun', bin, 'inspect', service, '--symbol', 'listMovements', '--refs', '--json', '--cwd', root], { stdout: 'pipe', stderr: 'pipe' })
  const timer = setTimeout(() => child.kill(), 15_000)
  const result = JSON.parse(await new Response(child.stdout).text())
  expect(await child.exited).toBe(0)
  clearTimeout(timer)
  expect(result.data.symbols[0]).toMatchObject({ name: 'listMovements', type: '(documentId: string & $brand<"records.document">) => Promise<Movement[]>' })
  expect(result.data.symbols[0].references.length).toBeGreaterThan(0)

  const missing = Bun.spawn(['bun', bin, 'inspect', 'modules/nope.ts', '--json', '--cwd', root], { stdout: 'pipe', stderr: 'pipe' })
  expect(await missing.exited).toBe(2)
}, 30_000)
