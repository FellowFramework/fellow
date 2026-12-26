import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { delimiter, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import type { Diagnostic } from '@fellowframework/core'

/**
 * Type intelligence from the TypeScript 7.1 API (`typescript/async`): the compiler runs as one native process that this
 * module keeps open, so a second question costs milliseconds instead of a new compilation. TypeScript is the
 * application's own dependency, resolved from its root: the CLI ships no compiler.
 */

export const TYPE_API_MINIMUM = '7.1.0'
/** What new applications depend on, and what `fellow upgrade` raises an older TypeScript to. Its minor versions break. */
export const TYPESCRIPT_RANGE = '~7.1.2'
/** Vue's own mapper of `.vue` files for TypeScript 7.1: an alpha with a version a day, so this is the one that was tested. */
export const VUE_MAPPER = { package: '@vue/content-mapper', version: '4.0.0-alpha.19' }

/** The version of the TypeScript installed in the application, or null. */
export function installedTypeScript(root: string): string | null {
  return installedVersion('typescript', root)
}

/** Version of a package as the application resolves it, or null when it is not installed. */
export function installedVersion(name: string, root: string): string | null {
  try {
    return (JSON.parse(readFileSync(Bun.resolveSync(`${name}/package.json`, root), 'utf8')) as { version?: string }).version ?? null
  } catch {
    return null
  }
}

/** `bin/tsc` of the TypeScript installed in the application, or null. */
export function typeScriptBin(root: string): string | null {
  try {
    const bin = join(dirname(Bun.resolveSync('typescript/package.json', root)), 'bin', 'tsc')
    return existsSync(bin) ? bin : null
  } catch {
    return null
  }
}

/** The content mappers of `tsconfig.json`: what TypeScript 7.1 reads `.vue`, `.astro` and other files through. */
function contentMappers(tsconfigPath: string): { package?: string; extensions?: string[] }[] {
  try {
    const { contentMappers: declared } = Bun.JSONC.parse(readFileSync(tsconfigPath, 'utf8')) as { contentMappers?: { package?: string; extensions?: string[] }[] }
    return Array.isArray(declared) ? declared : []
  } catch {
    return []
  }
}

export const hasContentMappers = (tsconfigPath: string): boolean => contentMappers(tsconfigPath).length > 0

/**
 * `.vue` files of the project that the type checker does not read: all of them, unless `tsconfig.json` declares a content
 * mapper for the extension. `fellow check` says how many, so a clean result is not taken for more than it is.
 */
export async function uncheckedVueFiles(root: string): Promise<number> {
  // Without `extensions`, a mapper reads the ones its own package names.
  if (contentMappers(join(root, 'tsconfig.json')).some((mapper) => mapper.extensions?.includes('.vue') ?? mapper.package === VUE_MAPPER.package)) return 0
  let count = 0
  for (const dir of ['src', 'modules']) {
    if (!existsSync(join(root, dir))) continue
    for await (const file of new Bun.Glob('**/*.vue').scan({ cwd: join(root, dir) })) if (!file.split('/').includes('node_modules')) count++
  }
  return count
}

/**
 * Content mappers declare `node` as the program that runs them. Fellow never runs on Node, and a Bun-only machine has
 * none: this is a PATH whose first `node` is Bun, for the type checker alone, with what TypeScript's synchronous API
 * misses in Bun (`mapper-preload.ts`). The program lives inside the application (`node_modules/.cache/fellow/bin`), never
 * in a shared temporary directory where another user could plant a `node`.
 */
export function pathWithBunAsNode(root: string): string | undefined {
  if (process.platform === 'win32') return process.env.PATH
  try {
    const dir = join(root, 'node_modules', '.cache', 'fellow', 'bin')
    const node = join(dir, 'node')
    const quote = (path: string) => `'${path.replaceAll("'", `'\\''`)}'`
    const program = `#!/bin/sh\nexec ${quote(process.execPath)} --preload ${quote(join(import.meta.dir, 'mapper-preload.ts'))} "$@"\n`
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    // A link to Bun, until 1.0.0-beta.8: written through, it would be Bun itself that is written.
    const written = lstatSync(node, { throwIfNoEntry: false })?.isFile() ? readFileSync(node, 'utf8') : null
    if (written !== program) {
      const fresh = `${node}.${process.pid}`
      writeFileSync(fresh, program, { mode: 0o700 })
      renameSync(fresh, node)
    }
    return `${dir}${delimiter}${process.env.PATH ?? ''}`
  } catch {
    return process.env.PATH
  }
}

/** True when the installed TypeScript is the native compiler with the API (7.1 or newer, pre-releases included). */
export function hasTypeApi(version: string | null): boolean {
  if (!version) return false
  const [major = 0, minor = 0] = version.split('.').map((part) => Number.parseInt(part, 10))
  return major > 7 || (major === 7 && minor >= 1)
}

/** "Cannot find name", with and without a suggestion of the compiler, and the one of JSX. */
export const NO_NAME = new Set(['TS2304', 'TS2503', 'TS2552', 'TS18004'])
/** What `fellow check` says of one of them. */
export const NO_NAME_ADVICE = 'Import it: `fellow fix` does when only one place exports the name.'

export interface ProposedFile {
  file: string
  text: string
}

export interface TypeCheckResult {
  diagnostics: Diagnostic[]
  /** Files of the program. */
  files: number
  /** True when the compiler was already open: the cost was the check alone. */
  warm: boolean
  ms: number
  /** Files checked with contents that are not on disk. */
  proposed: string[]
}

export interface InspectedSymbol {
  name: string
  kind: string
  line?: number
  type: string
  doc?: string
  /** For a route: the TypeScript shapes of params, query, body and output, as the client sees them. */
  shapes?: Record<string, string>
  references?: { file: string; line: number }[]
}

export interface InspectResult {
  file: string
  symbols: InspectedSymbol[]
  warm: boolean
  ms: number
}

/** A node of the syntax tree. Which of the optional parts it has depends on its kind. */
export interface AstNode {
  readonly kind: number
  readonly pos: number
  readonly end: number
  readonly parent?: AstNode
  readonly text?: string
  readonly name?: AstNode
  readonly propertyName?: AstNode
  readonly expression?: AstNode
  readonly argumentExpression?: AstNode
  readonly statement?: AstNode
  readonly thenStatement?: AstNode
  readonly condition?: AstNode
  readonly incrementor?: AstNode
  readonly operand?: AstNode
  readonly operator?: number
  readonly body?: AstNode
  readonly left?: AstNode
  readonly right?: AstNode
  readonly operatorToken?: AstNode
  readonly whenTrue?: AstNode
  readonly whenFalse?: AstNode
  readonly dotDotDotToken?: AstNode
  readonly initializer?: AstNode
  readonly tag?: AstNode
  readonly template?: AstNode
  readonly head?: AstNode
  readonly literal?: AstNode
  readonly templateSpans?: readonly AstNode[]
  readonly arguments?: readonly AstNode[]
  readonly typeArguments?: readonly AstNode[]
  readonly parameters?: readonly AstNode[]
  readonly properties?: readonly AstNode[]
  readonly members?: readonly AstNode[]
  readonly elements?: readonly AstNode[]
  readonly declarations?: readonly AstNode[]
  readonly statements?: readonly AstNode[]
  getText?(): string
  forEachChild(visit: (child: AstNode) => void): void
}
export interface TsType {
  readonly id: number
  readonly flags: number
}
export interface TsSymbol {
  readonly id: number
  readonly name: string
  readonly flags: number
  readonly declarations: readonly NodeHandle[]
  getDocumentationComment(checker: Checker): Promise<string>
}
interface TsSignature {
  readonly declaration?: NodeHandle
}
interface NodeHandle {
  readonly path: string
  readonly kind: number
  resolve(): Promise<AstNode | undefined>
}

/** The application's TypeScript project, open in the compiler. */
export interface ProjectView {
  root: string
  program: Program
  checker: Checker
  SyntaxKind: Record<string, number>
  SymbolFlags: Record<string, number>
  TypeFlags: Record<string, number>
}

export interface TypeService {
  check(options?: { files?: string[]; proposed?: ProposedFile[] }): Promise<TypeCheckResult>
  inspect(file: string, options?: { symbol?: string; references?: boolean; full?: boolean }): Promise<InspectResult>
  /**
   * Runs `work` on the project as it is on disk now, with `proposed` files that are written nowhere. What it is given is
   * valid only until it finishes.
   */
  read<T>(work: (project: ProjectView) => Promise<T>, proposed?: ProposedFile[]): Promise<T>
  close(): Promise<void>
}

export class TypeApiUnavailable extends Error {
  readonly diagnostic: Diagnostic
  constructor(diagnostic: Diagnostic) {
    super(diagnostic.message)
    this.diagnostic = diagnostic
  }
}

const unavailable = (message: string, suggestion: string) =>
  new TypeApiUnavailable({ id: 'FW-ENV-008', severity: 'error', rule: 'type-api-available', message, suggestion })

// The parts of the API this module uses. TypeScript is not a dependency of the CLI, so they are described here.
interface Api {
  createSnapshot(params: Record<string, unknown>): Promise<Snapshot>
  close(): Promise<void>
}
interface Snapshot {
  getProjects(): Project[]
  update(params: Record<string, unknown>): Promise<Snapshot>
  dispose(): Promise<void>
}
interface Project {
  program: Program
  checker: Checker
  languageService: { getReferencedSymbolsForNode(node: unknown, position: number): Promise<{ references: NodeHandle[] }[]> }
}
interface ApiDiagnostic {
  fileName?: string
  startPosition?: { line: number }
  code: number
  category: number
  text: string
  messageChain?: ApiDiagnostic[]
}
interface Program {
  getSourceFileNames(): Promise<readonly string[]>
  getSourceFile(file: string): Promise<AstNode | undefined>
  getConfigFileParsingDiagnostics(): Promise<readonly ApiDiagnostic[]>
  getGlobalDiagnostics(): Promise<readonly ApiDiagnostic[]>
  getProgramDiagnostics(): Promise<readonly ApiDiagnostic[]>
  getSyntacticDiagnostics(files?: readonly string[]): Promise<readonly ApiDiagnostic[]>
  getSemanticDiagnostics(files?: readonly string[]): Promise<readonly ApiDiagnostic[]>
}
interface Checker {
  getSymbolOfSourceFile(file: string): Promise<TsSymbol | undefined>
  getExportsOfModule(symbol: TsSymbol): Promise<readonly TsSymbol[]>
  getMemberInModuleExports(symbol: TsSymbol, name: string): Promise<TsSymbol | undefined>
  getSymbolAtLocation(nodes: readonly AstNode[]): Promise<readonly (TsSymbol | undefined)[]>
  getShorthandAssignmentValueSymbol(node: AstNode): Promise<TsSymbol | undefined>
  getAliasedSymbol(symbol: TsSymbol): Promise<TsSymbol>
  resolveName(name: string, meaning: number): Promise<TsSymbol | undefined>
  getTypeOfSymbol(symbol: TsSymbol): Promise<TsType>
  getTypeOfSymbol(symbols: readonly TsSymbol[]): Promise<readonly TsType[]>
  getTypeAtLocation(nodes: readonly AstNode[]): Promise<readonly TsType[]>
  getTypeFromTypeNode(node: AstNode): Promise<TsType>
  getDeclaredTypeOfSymbol(symbol: TsSymbol): Promise<TsType>
  getSignaturesOfType(type: TsType, kind: number): Promise<readonly TsSignature[]>
  getReturnTypeOfSignature(signature: TsSignature): Promise<TsType>
  getPropertiesOfType(type: TsType): Promise<readonly TsSymbol[]>
  getIndexInfosOfType(type: TsType): Promise<readonly unknown[]>
  getNonNullableType(type: TsType): Promise<TsType>
  isTypeAssignableTo(source: TsType, target: TsType): Promise<boolean>
  isArrayLikeType(type: TsType): Promise<boolean>
  getTypeArguments(type: TsType): Promise<readonly TsType[]>
  getAwaitedType(type: TsType): Promise<TsType | undefined>
  getBooleanType(): Promise<TsType>
  getNumberType(): Promise<TsType>
  getBigIntType(): Promise<TsType>
  getStringType(): Promise<TsType>
  typeToString(type: TsType, enclosing?: AstNode, flags?: number): Promise<string>
}

const TYPE_LIMIT = 600
type Flags = { Variable: number; Function: number; Class: number; Interface: number; Enum: number; TypeAlias: number }

function kindOf(flags: number, FLAG: Flags): string {
  if (flags & FLAG.Function) return 'function'
  if (flags & FLAG.Class) return 'class'
  if (flags & FLAG.Interface) return 'interface'
  if (flags & FLAG.TypeAlias) return 'type'
  if (flags & FLAG.Enum) return 'enum'
  if (flags & FLAG.Variable) return 'const'
  return 'value'
}

const cut = (text: string, full: boolean) => (full || text.length <= TYPE_LIMIT ? text : `${text.slice(0, TYPE_LIMIT)}… (${text.length} characters; pass full to see all)`)

/**
 * Opens the application's TypeScript project. The service keeps one compiler process: call `close()` when done, or the
 * command never exits.
 */
export async function openTypes(root: string): Promise<TypeService> {
  const tsconfig = join(root, 'tsconfig.json')
  if (!existsSync(tsconfig)) throw unavailable('There is no tsconfig.json at the project root.', 'Run this inside a Fellow application.')
  const version = installedTypeScript(root)
  if (!hasTypeApi(version)) {
    throw unavailable(
      version ? `TypeScript ${version} is installed: type intelligence needs the native compiler, ${TYPE_API_MINIMUM} or newer.` : 'TypeScript is not installed.',
      `Run \`bun add -d typescript@${TYPESCRIPT_RANGE}\`.`,
    )
  }
  const mappers = hasContentMappers(tsconfig)
  let api: Api
  let layer: (files: [string, string][]) => unknown
  let FLAG: Flags
  let NO_TRUNCATION: number
  let kinds: Pick<ProjectView, 'SyntaxKind' | 'SymbolFlags' | 'TypeFlags'>
  try {
    const asyncApi = (await import(Bun.resolveSync('typescript/async', root))) as { API: new (options?: { runExternalCode?: boolean }) => Api; SymbolFlags: Flags & Record<string, number>; TypeFlags: Record<string, number>; TypeFormatFlags: { NoTruncation: number } }
    const { SyntaxKind } = (await import(Bun.resolveSync('typescript/ast', root))) as { SyntaxKind: Record<string, number> }
    kinds = { SyntaxKind, SymbolFlags: asyncApi.SymbolFlags, TypeFlags: asyncApi.TypeFlags }
    FLAG = asyncApi.SymbolFlags
    NO_TRUNCATION = asyncApi.TypeFormatFlags.NoTruncation
    layer = ((await import(Bun.resolveSync('typescript/fs', root))) as { createFileSystemLayer: typeof layer }).createFileSystemLayer
    // The project is the developer's own: its content mappers run, as they do under `tsc --runExternalCode`.
    api = new asyncApi.API(mappers ? { runExternalCode: true } : {})
  } catch (cause) {
    throw unavailable(`The TypeScript API could not be loaded: ${(cause as Error).message}`, 'Reinstall the dependencies: `bun install`.')
  }

  let base: Snapshot | undefined
  const abs = (file: string) => (isAbsolute(file) ? file : resolve(root, file))
  const rel = (file: string) => relative(root, file).split('\\').join('/')

  /** The project as it is on disk now. Files may have changed since the last call, and nothing here watches them. */
  const current = async (): Promise<{ snapshot: Snapshot; warm: boolean }> => {
    if (!base) {
      // The compiler process starts with this call and keeps the environment it gets: `node`, for the mappers, is Bun.
      const path = process.env.PATH
      if (mappers) process.env.PATH = pathWithBunAsNode(root)
      try {
        base = await api.createSnapshot({ openProjects: [tsconfig] })
      } finally {
        if (mappers) process.env.PATH = path
      }
      return { snapshot: base, warm: false }
    }
    // A new snapshot of the same compiler, with everything read again. Updating the old one with `invalidateAll` keeps
    // a deleted file in the project and reports it as missing (TS6053); this sees files created, changed and deleted.
    const next = await api.createSnapshot({ openProjects: [tsconfig], fileNotifications: { invalidateAll: true } })
    await base.dispose().catch(() => undefined)
    base = next
    return { snapshot: next, warm: true }
  }
  const projectOf = (snapshot: Snapshot): Project => {
    const project = snapshot.getProjects()[0]
    if (!project) throw unavailable('TypeScript opened no project from tsconfig.json.', 'Check `include` in tsconfig.json.')
    return project
  }

  const message = (diagnostic: ApiDiagnostic): string => [diagnostic.text, ...(diagnostic.messageChain ?? []).map((next) => `  ${message(next)}`)].join('\n')
  const toDiagnostic = (diagnostic: ApiDiagnostic): Diagnostic => ({
    id: `TS${diagnostic.code}`,
    severity: 'error',
    rule: 'type-check',
    ...(diagnostic.fileName ? { file: rel(diagnostic.fileName), line: (diagnostic.startPosition?.line ?? 0) + 1 } : {}),
    message: message(diagnostic),
    ...(NO_NAME.has(`TS${diagnostic.code}`) && { suggestion: NO_NAME_ADVICE }),
  })

  const lineStarts = new Map<string, number[]>()
  const lineOf = (file: string, position: number): number => {
    let starts = lineStarts.get(file)
    if (!starts) {
      starts = [0]
      const text = existsSync(file) ? readFileSync(file, 'utf8') : ''
      for (let index = text.indexOf('\n'); index !== -1; index = text.indexOf('\n', index + 1)) starts.push(index + 1)
      lineStarts.set(file, starts)
    }
    let low = 0
    let high = starts.length - 1
    while (low < high) {
      const middle = (low + high + 1) >> 1
      if (starts[middle]! <= position) low = middle
      else high = middle - 1
    }
    return low + 1
  }

  // One request at a time: each one replaces the snapshot the previous one was reading.
  let queue: Promise<unknown> = Promise.resolve()
  const inTurn = <T>(work: () => Promise<T>): Promise<T> => {
    const run = queue.then(work, work)
    queue = run.catch(() => undefined)
    return run
  }

  const service: TypeService = {
    async check(options = {}) {
      const started = performance.now()
      const proposed = (options.proposed ?? []).map((entry) => ({ file: abs(entry.file), text: entry.text }))
      let { snapshot, warm } = await current()
      let temporary: Snapshot | undefined
      try {
        if (proposed.length > 0) {
          temporary = await snapshot.update({ fileSystem: layer(proposed.map((entry) => [entry.file, entry.text])), ensurePrograms: true })
          snapshot = temporary
        }
        const { program } = projectOf(snapshot)
        const only = options.files?.length ? options.files.map(abs) : undefined
        const found = [
          ...(await program.getConfigFileParsingDiagnostics()),
          ...(only ? [] : [...(await program.getGlobalDiagnostics()), ...(await program.getProgramDiagnostics())]),
          ...(await program.getSyntacticDiagnostics(only)),
          ...(await program.getSemanticDiagnostics(only)),
        ]
        // Category 1 is an error (DiagnosticCategory): suggestions and messages are not failures.
        const diagnostics = found.filter((diagnostic) => diagnostic.category === 1).map(toDiagnostic)
        return { diagnostics, files: (await program.getSourceFileNames()).length, warm, ms: Math.round(performance.now() - started), proposed: proposed.map((entry) => rel(entry.file)) }
      } finally {
        await temporary?.dispose().catch(() => undefined)
      }
    },

    async inspect(file, options = {}) {
      const started = performance.now()
      lineStarts.clear()
      const target = abs(file)
      if (!existsSync(target)) throw unavailable(`File not found: ${file}`, 'Pass a path relative to the project root.')
      const { snapshot, warm } = await current()
      const { checker, languageService } = projectOf(snapshot)
      const module = await checker.getSymbolOfSourceFile(target).catch(() => undefined)
      if (!module) throw unavailable(`${rel(target)} is not part of the TypeScript project, or exports nothing.`, 'Check `include` in tsconfig.json.')
      const full = !!options.full
      const symbols: InspectedSymbol[] = []
      for (const symbol of await checker.getExportsOfModule(module)) {
        if (options.symbol && symbol.name !== options.symbol) continue
        const kind = kindOf(symbol.flags, FLAG)
        const isType = kind === 'interface' || kind === 'type'
        const type = isType ? await checker.getDeclaredTypeOfSymbol(symbol) : await checker.getTypeOfSymbol(symbol)
        let text = await checker.typeToString(type, undefined, NO_TRUNCATION)
        if (kind === 'interface') {
          // An interface prints as its own name: list what it holds.
          const members: string[] = []
          for (const property of await checker.getPropertiesOfType(type)) members.push(`${property.name}: ${await checker.typeToString(await checker.getTypeOfSymbol(property), undefined, NO_TRUNCATION)}`)
          text = `{ ${members.join('; ')} }`
        }
        const declaration = symbol.declarations[0]
        const node = await declaration?.resolve().catch(() => undefined)
        const entry: InspectedSymbol = { name: symbol.name, kind, ...(node ? { line: lineOf(target, node.name?.pos ?? node.pos) } : {}), type: cut(text, full) }
        const doc = (await symbol.getDocumentationComment(checker).catch(() => '')).trim()
        if (doc) entry.doc = doc
        if (!isType) {
          const properties = await checker.getPropertiesOfType(type)
          // A schema (Zod and other Standard Schema libraries) carries the type it produces in `_output`.
          const produced = properties.find((property) => property.name === '_output')
          if (produced) entry.shapes = { output: cut(await checker.typeToString(await checker.getTypeOfSymbol(produced), undefined, NO_TRUNCATION), full) }
          // A route carries the types its client sees in the phantom property `__types`.
          const carrier = properties.find((property) => property.name === '__types')
          if (carrier) {
            const shapes: Record<string, string> = {}
            const carried = await checker.getTypeOfSymbol(carrier)
            const present = await checker.getNonNullableType(carried)
            for (const property of await checker.getPropertiesOfType(present)) {
              const shape = await checker.typeToString(await checker.getTypeOfSymbol(property), undefined, NO_TRUNCATION)
              if (shape !== 'undefined') shapes[property.name] = cut(shape, full)
            }
            if (Object.keys(shapes).length > 0) {
              entry.kind = 'route'
              entry.shapes = shapes
              entry.type = cut(text.replace(/<[\s\S]*$/, ''), full)
            }
          }
        }
        if (options.references && node?.name) {
          const seen = new Set<string>()
          const references: { file: string; line: number }[] = []
          for (const group of await languageService.getReferencedSymbolsForNode(node.name, node.name.pos + 1).catch(() => [])) {
            for (const reference of group.references) {
              const found = await reference.resolve().catch(() => undefined)
              if (!found) continue
              const referenceFile = (reference as unknown as { fileOwner?: { record?: { descriptor?: { fileName?: string } } } }).fileOwner?.record?.descriptor?.fileName ?? reference.path
              const key = `${referenceFile}:${found.pos}`
              if (seen.has(key)) continue
              seen.add(key)
              references.push({ file: rel(referenceFile), line: lineOf(referenceFile, found.pos) })
            }
          }
          entry.references = references.filter((reference) => !(reference.file === rel(target) && reference.line === entry.line)).sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line)
        }
        symbols.push(entry)
      }
      return { file: rel(target), symbols, warm, ms: Math.round(performance.now() - started) }
    },

    async read(work, proposed = []) {
      const { snapshot } = await current()
      if (proposed.length === 0) {
        const { program, checker } = projectOf(snapshot)
        return work({ root, program, checker, ...kinds })
      }
      const temporary = await snapshot.update({ fileSystem: layer(proposed.map((entry) => [abs(entry.file), entry.text])), ensurePrograms: true })
      try {
        const { program, checker } = projectOf(temporary)
        return await work({ root, program, checker, ...kinds })
      } finally {
        await temporary.dispose().catch(() => undefined)
      }
    },

    async close() {
      await base?.dispose().catch(() => undefined)
      base = undefined
      await api.close().catch(() => undefined)
    },
  }
  return {
    check: (options) => inTurn(() => service.check(options)),
    inspect: (file, options) => inTurn(() => service.inspect(file, options)),
    read: (work, proposed) => inTurn(() => service.read(work, proposed)),
    close: () => inTurn(() => service.close()),
  }
}
