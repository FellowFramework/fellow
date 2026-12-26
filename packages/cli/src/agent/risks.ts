import type { Diagnostic } from '@fellowframework/core'
import { isSensitiveKey } from '@fellowframework/core/project'
import { type Asking, type Code, EACH, followValues, syntax } from './origins'
import type { AstNode } from './types'

/**
 * Mistakes that compile, pass the tests that exist and show later: with many rows, two people at once, or somebody who
 * looks for them (ADR 0056). Each rule follows a value or a call from where it starts, so it says little and has a reason.
 */

export const RISK_RULES = ['FW-SQL-004', 'FW-SQL-005', 'FW-SQL-006', 'FW-SQL-007', 'FW-CODE-007', 'FW-CODE-008', 'FW-ROUTE-015', 'FW-ROUTE-018', 'FW-PAGE-004']

export interface Reading extends Code {
  /** The function whose code has the node. */
  ownerOf(node: AstNode): Asking | undefined
  /** Functions that routes and pages that only read run. */
  readers: ReadonlySet<Asking>
  /** Texts of `query()` put together at run time. */
  glued: readonly AstNode[]
  /** Queries with a whole text, and what goes in each `$n`. */
  statements: readonly { node: AstNode; text: string; values: readonly AstNode[] }[]
  queries: readonly { file: string; line: number; text: string }[]
  /**
   * Routes that change data: the permission they ask for, whether the code writes in the database, whether it looks at who
   * is calling, and whether the audit row is saved apart from the change in an application that wants them together.
   */
  changes: readonly { file: string; name: string; method: string; permission: string | null; writes: boolean; asksWho: boolean; recordsApart: boolean; leaves: boolean }[]
  /** A call of the framework that runs what it receives inside a tenant. */
  opensTenant(call: AstNode): boolean
  sources: readonly { file: string; source: AstNode }[]
  /** Where a node is. A comment that answers the warning may also be above any of the others. */
  at(node: AstNode, ...others: AstNode[]): { file: string; line: number }
}

const LOCKS = /\bfor\s+(?:no\s+key\s+)?update\b|\bpg_(?:try_)?advisory_/i
const READS = new Set(['read', 'view', 'list', 'show', 'get', 'ler', 'ver', 'listar', 'consultar', 'consulta', 'leitura', 'visualizar', 'leer', 'lire', 'lesen', 'leggere'])
/** Last word, or last two, of a name that holds a secret. The token of a page and the word one searches for are none. */
const SECRET = /(?:^|_)(?:pass(?:word|wd|phrase)|senha|secret|segredo|contrasena|(?<!palabra_)clave|(?<!(?:page|next|prev|previous|continuation|cursor|sync|cancel|cancellation|csrf|xsrf|design)_)token|bearer|authorization|credentials|(?:api|private|secret|access)_key|chave_(?:api|privada|secreta))$/
const LOGGERS = new Set(['log', 'info', 'warn', 'error', 'debug', 'trace'])
/** What opens an address: `fetch`, and the names it has in the libraries that wrap it. */
const OPENS = /^(?:(?:globalThis|global|window|self|Bun)\.)?fetch$|^(?:\$fetch|ofetch|axios|ky|got)(?:\.(?:get|post|put|patch|delete|head|request|raw))?$/

const words = (name: string) => name.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase()

/** A statement and each one inside its parentheses, every one of them without what its own parentheses have. */
function levels(text: string): string[] {
  const inside: string[] = []
  let rest = text
  for (let before = ''; before !== rest; ) {
    before = rest
    rest = rest.replace(/\(([^()]*)\)/g, (_, inner: string) => {
      inside.push(inner)
      return ' '
    })
  }
  return [rest, ...inside]
}

export async function readRisks(reading: Reading): Promise<Diagnostic[]> {
  const { view, ownerOf, targetOf, calls, at } = reading
  const { checker, SyntaxKind: K } = view
  const { is, unwrap, isFunction, nameOf, chainOf } = syntax(K)
  const { comesFrom, declared, given, isFixed, isFree, canBeAnyText } = followValues(reading)
  const found: Diagnostic[] = []
  const add = (node: AstNode, diagnostic: Omit<Diagnostic, 'severity' | 'file' | 'line'>, ...others: AstNode[]) => found.push({ ...diagnostic, severity: 'warning', ...at(node, ...others) })

  const shown = (node: AstNode): string => {
    const inner = unwrap(node)!
    if (is(inner, K.ArrayLiteralExpression) && is(inner.elements?.[0], K.SpreadElement)) return shown(inner.elements[0].expression!)
    if (is(inner, K.CallExpression)) return `${nameOf(inner.expression!) ?? 'call'}(…)`
    if (is(inner, K.PropertyAccessExpression)) return `${shown(inner.expression!)}.${inner.name!.text}`
    return nameOf(inner) ?? '…'
  }

  // ── A query for each item of a list, in what only reads ──────────────
  const asking = new Map<Asking, boolean>()
  const asksDatabase = (unit: Asking): boolean => {
    const known = asking.get(unit)
    if (known !== undefined) return known
    asking.set(unit, false)
    const result = unit.asked.length > 0 || unit.references.some(({ node }) => {
      const target = targetOf(node)
      return !!target && target !== unit && asksDatabase(target)
    })
    asking.set(unit, result)
    return result
  }
  /** A loop that ends when it finds what it looks for. */
  const stops = (loop: AstNode): boolean => {
    let yes = false
    const look = (node: AstNode): void => {
      if (isFunction(node)) return
      yes ||= is(node, K.ReturnStatement, K.BreakStatement)
      node.forEachChild(look)
    }
    loop.statement!.forEachChild(look)
    return yes
  }
  /** The list a loop goes through, one by one. A step of 500, or a page at a time, is not that. */
  const listOf = (loop: AstNode): AstNode | undefined => {
    if (is(loop, K.ForOfStatement, K.ForInStatement)) return loop.expression
    if (is(loop, K.ForStatement)) {
      if (!is(loop.incrementor, K.PostfixUnaryExpression, K.PrefixUnaryExpression) || !is(loop.condition, K.BinaryExpression)) return undefined
      return [loop.condition.left, loop.condition.right].map(unwrap).find((side) => is(side, K.PropertyAccessExpression) && /^(?:length|size)$/.test(side.name!.text!))?.expression
    }
    // `while (queue.length) … queue.shift()`
    let list: AstNode | undefined
    const look = (node: AstNode): void => {
      const callee = is(node, K.CallExpression) ? node.expression : undefined
      if (is(callee, K.PropertyAccessExpression) && /^(?:pop|shift)$/.test(callee.name!.text!)) list ??= callee.expression
      node.forEachChild(look)
    }
    look(loop)
    return list
  }
  const loopAround = (node: AstNode): { loop: AstNode; over: AstNode; item?: AstNode } | undefined => {
    for (let child = node, parent = node.parent; parent; child = parent, parent = parent.parent) {
      // Each tenant is asked apart: that is what the isolation is for.
      if (is(parent, K.CallExpression) && reading.opensTenant(parent)) return undefined
      if (is(parent, K.ForOfStatement, K.ForInStatement, K.ForStatement, K.WhileStatement, K.DoStatement) && parent.statement === child) {
        const over = stops(parent) ? undefined : listOf(parent)
        return over && { loop: parent, over, item: is(parent, K.ForOfStatement) ? parent.initializer?.declarations?.[0]?.name : undefined }
      }
      if (is(parent, K.CallExpression) && parent.arguments?.[0] === child && (child === node || isFunction(child))) {
        const callee = parent.expression!
        if (is(callee, K.PropertyAccessExpression) && EACH.has(callee.name!.text!)) return { loop: parent, over: callee.expression!, item: child.parameters?.[0]?.name }
      }
      // What is written inside `transaction(async () => …)` runs there. A function with a name runs where it is called.
      if (isFunction(parent) && !is(parent.parent, K.CallExpression)) return undefined
    }
    return undefined
  }
  /** A list of lists: each query is for a whole batch. */
  const isBatch = async (item: AstNode | undefined): Promise<boolean> => {
    const [type] = is(item, K.Identifier) ? await checker.getTypeAtLocation([item]) : []
    return !!type && checker.isArrayLikeType(type)
  }
  const loops = new Set<AstNode>()
  for (const unit of reading.readers) {
    // A text that changes with the item (the name of a table) cannot be one query.
    const places = [...unit.asked.filter(({ whole }) => whole).map(({ node }) => ({ node, what: 'a query' })), ...unit.references.flatMap(({ node }) => {
      const target = targetOf(node)
      return target && target !== unit && asksDatabase(target) ? [{ node, what: `\`${target.name}\`, which asks the database,` }] : []
    })]
    for (const { node, what } of places) {
      const around = loopAround(node)
      if (!around || loops.has(around.loop)) continue
      loops.add(around.loop)
      if ((await isFixed(around.over)) || (await isBatch(around.item))) continue
      add(node, {
        id: 'FW-SQL-006', rule: 'one-query-per-list',
        message: `${what[0]!.toUpperCase()}${what.slice(1)} runs for each item of \`${shown(around.over)}\`: a list of 100 asks 100 times.`,
        suggestion: 'Ask once for all of them (`where id = any(${ids}::uuid[])`, or a join) and match the rows in memory.',
      }, around.loop)
    }
  }

  // ── Text of the request, glued into a query or used as an address ────
  for (const argument of reading.glued) {
    if (!(await canBeAnyText(argument)) || !(await comesFrom(argument, 'request'))) continue
    add(argument, {
      id: 'FW-SQL-005', rule: 'values-are-parameters',
      message: 'Text of the request is glued into the query: whoever sends it can change what the query does.',
      suggestion: 'Pass the value apart: sql`… where name = ${value}`, or `query(text, [value])` with `$1` in the text. For a column or a direction, take it from a list written in the code.',
    })
  }
  const wanted = (file: string) => /^(?:app\.ts$|modules\/|src\/)/.test(file)
  /** `for (const token of text.split(' '))`: a word, and no secret. */
  const isWord = async (node: AstNode): Promise<boolean> => {
    const place = is(node, K.Identifier) ? await declared(node) : undefined
    const loop = place?.parent?.parent
    const list = unwrap(is(loop, K.ForOfStatement) ? loop.expression : is(place, K.Parameter) && is(loop, K.CallExpression) && is(loop.expression, K.PropertyAccessExpression) ? loop.expression.expression : undefined)
    return is(list, K.CallExpression) && /^(?:split|match|matchAll|tokenize)$/.test(nameOf(list.expression!) ?? '')
  }
  /** The secret a value takes to the log. `hides`: the logger does not write the fields that have the name of one. */
  const secretIn = async (node: AstNode | undefined, hides: boolean): Promise<string | undefined> => {
    const inner = unwrap(node)
    if (!inner) return undefined
    const first = async (values: readonly (AstNode | undefined)[], hidden: boolean) => {
      for (const value of values) {
        const secret = await secretIn(value, hidden)
        if (secret) return secret
      }
      return undefined
    }
    const name = nameOf(inner)
    if (name !== undefined) {
      if (SECRET.test(words(name))) return (await canBeAnyText(inner)) && !(await isWord(inner)) ? name : undefined
      return hides ? undefined : fieldIn(inner)
    }
    if (is(inner, K.TemplateExpression)) return first(inner.templateSpans!.map((span) => span.expression), false)
    if (is(inner, K.ConditionalExpression)) return first([inner.whenTrue, inner.whenFalse], hides)
    if (is(inner, K.BinaryExpression)) return is(inner.operatorToken, K.PlusToken, K.QuestionQuestionToken, K.BarBarToken) ? first([inner.left, inner.right], hides && !is(inner.operatorToken, K.PlusToken)) : undefined
    if (is(inner, K.CallExpression)) return nameOf(inner.expression!) === 'stringify' ? secretIn(inner.arguments?.[0], false) : undefined
    if (!is(inner, K.ObjectLiteralExpression)) return undefined
    for (const property of inner.properties ?? []) {
      const key = property.name?.text ?? ''
      if (hides && isSensitiveKey(key)) continue
      const secret = await secretIn(is(property, K.ShorthandPropertyAssignment) ? property.name : (property.initializer ?? (is(property, K.SpreadAssignment) ? property.expression : undefined)), hides)
      if (secret) return secret
    }
    return undefined
  }
  /** `console.log(input.body)`: what is written whole takes its password along. */
  const fieldIn = async (node: AstNode): Promise<string | undefined> => {
    const [type] = await checker.getTypeAtLocation([node])
    const fields = type ? await checker.getPropertiesOfType(await checker.getNonNullableType(type)) : []
    for (const field of fields) if (SECRET.test(words(field.name)) && (await isFree(await checker.getTypeOfSymbol(field)))) return `${shown(node)}.${field.name}`
    return undefined
  }
  const callsIn = (source: AstNode): AstNode[] => {
    const list: AstNode[] = []
    const look = (node: AstNode): void => {
      if (is(node, K.CallExpression)) list.push(node)
      node.forEachChild(look)
    }
    source.forEachChild(look)
    return list
  }
  for (const { file, source } of reading.sources) {
    if (!wanted(file)) continue
    for (const call of callsIn(source)) {
      const callee = call.expression!
      const address = call.arguments?.[0]
      if (address && OPENS.test(chainOf(callee) ?? '') && !targetOf(callee.name ?? callee)) {
        if ((await canBeAnyText(address)) && (await comesFrom(address, 'request', 'host'))) {
          add(call, {
            id: 'FW-CODE-008', rule: 'outside-addresses',
            message: 'The server opens an address that comes from the request: it can be made to call what only it reaches (another service, the metadata of the cloud).',
            suggestion: 'Use `safeFetch` from `@fellowframework/core`: it refuses addresses that are not public and checks each redirect (fellow docs tenancy).',
          })
        }
        continue
      }
      if (!is(callee, K.PropertyAccessExpression) || !LOGGERS.has(callee.name!.text!)) continue
      const logger = nameOf(callee.expression!)
      if (logger !== 'console' && logger !== 'log' && logger !== 'logger') continue
      for (const argument of call.arguments ?? []) {
        const secret = await secretIn(argument, logger !== 'console')
        if (!secret) continue
        add(call, {
          id: 'FW-CODE-007', rule: 'no-secrets-in-logs',
          message: `\`${secret}\` is written to the log, where it stays and whoever reads the logs sees it.`,
          suggestion: 'Leave it out. To tell two of them apart, log an id. The fields of `log` with the name of a secret are hidden; the ones of `console` are not.',
        })
        break
      }
    }
  }

  // ── What changes data ────────────────────────────────────────────────
  for (const { file, line, text: query } of reading.queries) {
    const bare = query.replace(/--[^\n]*|\/\*[\s\S]*?\*\//g, ' ').replace(/'(?:[^']|'')*'/g, "''")
    // `with due as (…) update …`: the first of these words is what the statement does.
    const change = levels(bare).filter((text) => !/\bwhere\b/i.test(text)).map((text) => /^\s*(?:with\b[\s\S]*?\s)?(select|insert|update|delete|merge|values)\s/i.exec(text)?.[1]!.toLowerCase()).find((verb) => verb === 'update' || verb === 'delete')
    if (!change) continue
    found.push({
      id: 'FW-SQL-004', severity: 'warning', rule: 'changes-have-a-where', file, line,
      message: `\`${change}\` without \`where\`: it changes every row of the tenant, or of the table when it has none.`,
      suggestion: 'Say which rows (`where id = ${id}`). When it is meant for all of them, `where true` says so.',
    })
  }
  const locks = (unit: Asking, seen = new Set<Asking>()): boolean => {
    if (seen.has(unit)) return false
    seen.add(unit)
    return unit.asked.some(({ text: query }) => LOCKS.test(query)) || unit.references.some(({ node }) => {
      const target = targetOf(node)
      return !!target && locks(target, seen)
    })
  }
  const numbers = Promise.all([checker.getNumberType(), checker.getBigIntType()])
  /** A sum of numbers, and not of texts. */
  const isSum = async (node: AstNode): Promise<boolean> => {
    if (!is(node, K.BinaryExpression) || !is(node.operatorToken, K.PlusToken, K.MinusToken, K.AsteriskToken, K.SlashToken)) return false
    const [type] = await checker.getTypeAtLocation([node])
    for (const kind of await numbers) if (type && (await checker.isTypeAssignableTo(type, kind))) return true
    return false
  }
  /** Whether an expression uses that column of a row the database gave. */
  const uses = async (node: AstNode, column: string, seen: Set<AstNode>): Promise<boolean> => {
    if (is(node, K.PropertyAccessExpression, K.ElementAccessExpression, K.Identifier)) {
      if (words(nameOf(node) ?? '') === column) return comesFrom(node, 'row')
      const place = is(node, K.Identifier) ? await declared(node) : undefined
      if (!is(place, K.VariableDeclaration) || !place.initializer || seen.has(place)) return false
      seen.add(place)
      return uses(place.initializer, column, seen)
    }
    for (const child of childrenOf(node)) if (await uses(child, column, seen)) return true
    return false
  }
  const childrenOf = (node: AstNode): AstNode[] => {
    const children: AstNode[] = []
    node.forEachChild((child) => void children.push(child))
    return children
  }
  /** Whether a value is a sum done with that column: where it is used, in a variable, or where the function is called. */
  const sumsWith = async (node: AstNode | undefined, column: string, seen = new Set<AstNode>()): Promise<boolean> => {
    if (!node || seen.has(node)) return false
    seen.add(node)
    if (await isSum(node)) return uses(node, column, new Set())
    if (is(node, K.Identifier)) {
      const place = await declared(node)
      const values = is(place, K.Parameter) ? given(place) : is(place, K.VariableDeclaration) ? [place.initializer] : []
      for (const value of values) if (await sumsWith(value, column, seen)) return true
      return false
    }
    if (isFunction(node)) return false
    for (const child of childrenOf(node)) if (await sumsWith(child, column, seen)) return true
    return false
  }
  for (const { node, text: query, values } of reading.statements) {
    if (!/^\s*update\b/i.test(query)) continue
    const where = query.search(/\bwhere\b/i)
    for (const [, column, position] of query.matchAll(/(?:\bset|,)\s*"?(\w+)"?\s*=\s*\$(\d+)/gi)) {
      // `where … and quantity = ${old.quantity}` refuses when somebody changed it in between.
      if (where > 0 && new RegExp(`\\b${column}\\b`, 'i').test(query.slice(where))) continue
      if (!(await sumsWith(values[Number(position) - 1], words(column!)))) continue
      const unit = ownerOf(node)
      if (unit && [unit, ...(calls.get(unit) ?? []).map(ownerOf)].some((one) => one && locks(one))) continue
      add(node, {
        id: 'FW-SQL-007', rule: 'sums-happen-in-the-database',
        message: `\`${column}\` receives a sum done with a value read before: of two requests at the same time, one is lost.`,
        suggestion: `Do the sum in the database (\`set ${column} = ${column} - \${n}\`), with the limit in the \`where\` (\`and ${column} >= \${n}\`), or read the row with \`for update\` in the same transaction.`,
      })
    }
  }
  for (const { file, name, method, permission, writes, asksWho, recordsApart, leaves } of reading.changes) {
    if (leaves) {
      found.push({
        id: 'FW-ROUTE-018', severity: 'warning', rule: 'a-change-and-its-record-are-one', file,
        message: `${name} is \`atomic\`, and part of what it saves is inside \`runAsTenant()\`, which has a transaction of its own: it stays when the rest is undone.`,
        suggestion: 'Send that part to the other tenant in a job (`dispatch` with its `envelope`), which leaves only when the route is saved.',
      })
    }
    if (writes && recordsApart) {
      found.push({
        id: 'FW-ROUTE-018', severity: 'warning', rule: 'a-change-and-its-record-are-one', file,
        message: `${name} changes data in one transaction and records it in another: when the second fails, the change stays without its record.`,
        suggestion: 'Add `atomic: true` to the route: what the handler writes, `audit()` and the answer of `idempotent` are then saved together or not at all.',
      })
    }
    if (permission === null || asksWho || !READS.has(words(permission.split('.').at(-1)!))) continue
    if (method === 'POST' && !writes) continue
    found.push({
      id: 'FW-ROUTE-015', severity: 'warning', rule: 'changes-need-their-permission', file,
      message: `${name} changes data, asks for "${permission}", a permission to read, and never looks at who is calling: whoever can see can also change.`,
      suggestion: 'Declare a permission for the change in `module.ts` and use it in `access`, or check a policy in the service.',
    })
  }
  return found
}
