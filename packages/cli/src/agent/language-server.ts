import { existsSync, readFileSync } from 'node:fs'
import { extname, join, relative, resolve } from 'node:path'
import { FellowError } from '@fellowframework/core'
import { hasTypeApi, installedVersion, pathWithBunAsNode, typeScriptBin } from './types'

/** Place in a file as the protocol says it: from zero, the column in UTF-16. */
interface Place {
  line: number
  character: number
}
interface TextEdit {
  range: { start: Place; end: Place }
  newText: string
}
interface WorkspaceEdit {
  changes?: Record<string, TextEdit[]>
  documentChanges?: { textDocument?: { uri: string }; edits?: TextEdit[] }[]
}
interface NamedPlace {
  name: string
  selectionRange?: { start: Place }
  children?: NamedPlace[]
}
export interface Edited {
  file: string
  text: string
  /** The lines that change, from one. */
  lines: number[]
}

export interface LanguageServer {
  /** What each file is with `symbol` of `file` called `to`, everywhere the compiler knows it. Nothing is written. */
  rename(file: string, symbol: string, to: string): Promise<Edited[]>
  /** The file with the import that a name in it lacks, when only one place exports the name. */
  imports(file: string, text: string, missing: { line: number; code: number; message: string }[]): Promise<{ text: string; added: string[] }>
  close(): void
}

const LANGUAGES: Record<string, string> = { '.tsx': 'typescriptreact', '.jsx': 'javascriptreact', '.js': 'javascript', '.mjs': 'javascript', '.vue': 'vue', '.astro': 'astro' }
const PATIENCE = 60_000

function apply(text: string, edits: TextEdit[]): string {
  const starts = [0]
  for (let at = text.indexOf('\n'); at !== -1; at = text.indexOf('\n', at + 1)) starts.push(at + 1)
  const offset = ({ line, character }: Place) => (starts[line] ?? text.length) + character
  // From the end, so that the places of the others stay true.
  for (const { range, newText } of [...edits].sort((a, b) => offset(b.range.start) - offset(a.range.start))) text = text.slice(0, offset(range.start)) + newText + text.slice(offset(range.end))
  return text
}

/** TypeScript's own language server, the one an editor opens, for the changes that the compiler knows how to make. */
export async function openLanguageServer(root: string): Promise<LanguageServer> {
  const bin = typeScriptBin(root)
  if (!bin || !hasTypeApi(installedVersion('typescript', root))) throw new FellowError('environment.typescript', 'This needs TypeScript 7.1 or newer in the application: run `bun add -d typescript@~7.1.0`.')
  const child = Bun.spawn([process.execPath, bin, '--lsp', '--stdio'], { cwd: root, stdin: 'pipe', stdout: 'pipe', stderr: 'ignore', env: { ...process.env, PATH: pathWithBunAsNode(root) } })
  const waiting = new Map<number, { resolve(value: unknown): void; reject(cause: Error): void }>()
  let last = 0
  const send = (message: object) => {
    const body = JSON.stringify({ jsonrpc: '2.0', ...message })
    child.stdin.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`)
    void child.stdin.flush()
  }
  const ask = <T>(method: string, params: unknown): Promise<T> => {
    const id = ++last
    const { promise, resolve, reject } = Promise.withResolvers<unknown>()
    waiting.set(id, { resolve, reject })
    send({ id, method, params })
    const late = setTimeout(() => reject(new Error(`TypeScript did not answer ${method} in ${PATIENCE / 1000} s.`)), PATIENCE)
    return promise.finally(() => (clearTimeout(late), waiting.delete(id))) as Promise<T>
  }
  const read = async () => {
    let buffer = Buffer.alloc(0)
    for await (const chunk of child.stdout) {
      buffer = Buffer.concat([buffer, chunk])
      for (;;) {
        const head = buffer.indexOf('\r\n\r\n')
        const length = head < 0 ? null : /content-length: *(\d+)/i.exec(buffer.toString('latin1', 0, head))
        if (!length || buffer.length < head + 4 + Number(length[1])) break
        const message = JSON.parse(buffer.toString('utf8', head + 4, head + 4 + Number(length[1]))) as { id?: number; method?: string; params?: { items?: unknown[] }; result?: unknown; error?: { message: string } }
        buffer = buffer.subarray(head + 4 + Number(length[1]))
        if (message.id === undefined) continue
        // What it asks of an editor: its settings, which are the ones it has by itself.
        if (message.method) send({ id: message.id, result: message.params?.items?.map(() => null) ?? null })
        else if (message.error) waiting.get(message.id)?.reject(new FellowError('typescript.refused', message.error.message))
        else waiting.get(message.id)?.resolve(message.result)
      }
    }
    for (const { reject } of waiting.values()) reject(new Error('The language server of TypeScript stopped.'))
  }
  void read().catch((cause: Error) => {
    for (const { reject } of waiting.values()) reject(cause)
  })

  const uri = (file: string) => Bun.pathToFileURL(join(root, file)).href
  const opened = new Set<string>()
  const open = (file: string, text: string) => {
    if (opened.has(file)) send({ method: 'textDocument/didClose', params: { textDocument: { uri: uri(file) } } })
    opened.add(file)
    send({ method: 'textDocument/didOpen', params: { textDocument: { uri: uri(file), languageId: LANGUAGES[extname(file)] ?? 'typescript', version: 1, text } } })
  }
  const editsOf = (edit: WorkspaceEdit | null) => {
    const files = new Map<string, TextEdit[]>()
    const all = [...Object.entries(edit?.changes ?? {}), ...(edit?.documentChanges ?? []).flatMap(({ textDocument, edits }) => (textDocument && edits ? [[textDocument.uri, edits] as const] : []))]
    for (const [address, edits] of all) {
      const file = relative(root, Bun.fileURLToPath(address)).replaceAll('\\', '/')
      files.set(file, [...(files.get(file) ?? []), ...edits])
    }
    return files
  }

  try {
    await ask('initialize', {
      processId: process.pid,
      rootUri: uri(''),
      workspaceFolders: [{ uri: uri(''), name: 'application' }],
      capabilities: { workspace: { workspaceEdit: { documentChanges: true }, configuration: true }, textDocument: { documentSymbol: { hierarchicalDocumentSymbolSupport: true }, codeAction: { codeActionLiteralSupport: { codeActionKind: { valueSet: ['quickfix'] } } } } },
      // The project is the developer's own: its content mappers run, as they do under `fellow check`.
      initializationOptions: { runExternalCode: true },
    })
    send({ method: 'initialized', params: {} })
  } catch (cause) {
    child.kill()
    throw cause
  }

  return {
    async rename(file, symbol, to) {
      open(file, readFileSync(join(root, file), 'utf8'))
      const symbols = (await ask<NamedPlace[] | null>('textDocument/documentSymbol', { textDocument: { uri: uri(file) } })) ?? []
      const [first, ...inside] = symbol.split('.')
      let found = symbols.filter(({ name }) => name === first)
      for (const name of inside) found = found.flatMap(({ children }) => children ?? []).filter((child) => child.name === name)
      const place = found[0]?.selectionRange?.start
      if (!place) throw new FellowError('rename.unknown_symbol', `${file} does not declare ${symbol}. It declares: ${symbols.map(({ name }) => name).slice(0, 20).join(', ') || 'nothing'}.`)
      const edits = editsOf(await ask<WorkspaceEdit | null>('textDocument/rename', { textDocument: { uri: uri(file) }, position: place, newName: to }))
      return [...edits].map(([path, changes]) => ({ file: path, text: apply(readFileSync(join(root, path), 'utf8'), changes), lines: [...new Set(changes.map(({ range }) => range.start.line + 1))].sort((a, b) => a - b) })).sort((a, b) => a.file.localeCompare(b.file))
    },

    async imports(file, text, missing) {
      const added: string[] = []
      let pushed = 0
      for (const { line: before, code, message } of missing) {
        const line = before + pushed
        const name = /'([^']+)'/.exec(message)?.[1]
        const column = name ? text.split('\n')[line - 1]?.search(new RegExp(`(?<![\\w$.])${RegExp.escape(name)}(?![\\w$])`)) : undefined
        // Two uses of one name are two errors, and one import.
        if (!name || column === undefined || column < 0 || added.some((one) => one.startsWith(`${name} `))) continue
        open(file, text)
        const range = { start: { line: line - 1, character: column }, end: { line: line - 1, character: column + name.length } }
        const actions = (await ask<{ title: string; edit?: WorkspaceEdit }[] | null>('textDocument/codeAction', { textDocument: { uri: uri(file) }, range, context: { only: ['quickfix'], diagnostics: [{ range, code, source: 'ts', message, severity: 1 }] } })) ?? []
        const ways = actions.filter(({ title, edit }) => edit && /^(?:Add import|Update import) from /.test(title))
        const written = ways.length === 1 ? editsOf(ways[0]!.edit!).get(file) : undefined
        if (!written) continue
        // As the rest of the file is written, or as Fellow writes: the compiler puts `"` and `;` where it cannot tell.
        const [quotes, ends] = [/\bfrom "/.test(text), /;[ \t]*$/m.test(text)]
        const edits = written.map((edit) => ({ ...edit, newText: [edit.newText].map((said) => (quotes ? said : said.replaceAll('"', "'"))).map((said) => (ends ? said : said.replace(/;(?=\s*$)/gm, '')))[0]! }))
        const from = /from ["'](.+)["']/.exec(ways[0]!.title)?.[1] ?? ''
        // The inside of another module is not for this one: `public.ts` is, and which of the two is meant is not known here.
        const target = relative(root, from.startsWith('.') ? resolve(root, file, '..', from) : from.startsWith('~/') ? join(root, from.slice(2)) : '')
        const [own, other] = [/^modules\/([^/]+)\//.exec(file)?.[1], /^modules\/([^/]+)\/(.*)$/.exec(target)]
        if (other && other[1] !== own && !/^public(?:\.ts)?$/.test(other[2]!)) continue
        text = apply(text, edits)
        added.push(`${name} from '${from}'`)
        // The lines below went down with the import.
        pushed += edits.reduce((sum, edit) => sum + edit.newText.split('\n').length - 1 - (edit.range.end.line - edit.range.start.line), 0)
      }
      return { text, added }
    },

    close() {
      child.kill()
    },
  }
}

/** Where the old name is still written as text (a message, a test, a document), which the compiler does not follow. */
export function mentions(root: string, name: string, texts: Map<string, string>): { file: string; line: number }[] {
  const word = new RegExp(`(?<![\\w$])${RegExp.escape(name)}(?![\\w$])`)
  const found: { file: string; line: number }[] = []
  for (const dir of ['app.ts', 'src', 'modules', 'docs', 'README.md', 'AGENTS.md']) {
    if (!existsSync(join(root, dir))) continue
    const files = dir.includes('.') ? [dir] : [...new Bun.Glob('**/*.{ts,tsx,js,jsx,vue,astro,md,mdx,sql,json}').scanSync({ cwd: join(root, dir) })].map((file) => `${dir}/${file}`)
    for (const file of files.filter((path) => !path.includes('node_modules/')).sort()) {
      const text = texts.get(file) ?? readFileSync(join(root, file), 'utf8')
      if (!text.includes(name)) continue
      text.split('\n').forEach((line, index) => word.test(line) && found.push({ file, line: index + 1 }))
    }
  }
  return found
}
