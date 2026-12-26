import type { AstNode, ProjectView, TsSymbol, TsType } from './types'

/**
 * Where the values of a program come from: rules have to tell the text of a request from the one the code wrote
 * (ADR 0056). What a function gives back is read once, in terms of what it receives, and each call puts its own arguments
 * there. A function that calls itself, or that a hundred places call, costs the same.
 */

/** A function of the application and what it asks of the database. */
export interface Asking {
  name: string
  file: string
  references: readonly { node: AstNode }[]
  /** Its own queries. One that is not `whole` has a text that is only complete at run time. */
  asked: readonly { node: AstNode; text: string; whole: boolean }[]
}

/** What `system.ts` knows of the code when it has read it. */
export interface Code {
  view: ProjectView
  /** The function, method or module-level value declared at a node. */
  functionAt(node: AstNode): Asking | undefined
  /** The function a name leads to, when it is one of the application. */
  targetOf(name: AstNode): Asking | undefined
  real(symbol: TsSymbol): Promise<TsSymbol>
  /** Calls of each function, by the function. */
  calls: ReadonlyMap<Asking, readonly AstNode[]>
  /** Lists whose items a function receives by its name (`urls.map(load)`). */
  lists: ReadonlyMap<Asking, readonly AstNode[]>
  /** Each `sql` and `query` of the framework. */
  asks: ReadonlySet<AstNode>
}

/** A node of the kind asked for. The mark only exists for the compiler: a node of another kind goes on being a node. */
type Found = AstNode & { readonly asked: true }

/** Methods of a list that run a function for each item. */
export const EACH: ReadonlySet<string> = new Set(['map', 'forEach', 'flatMap', 'filter', 'some', 'every', 'find', 'findLast', 'reduce'])
/** Methods that give back what they were called on, or part of it. */
const KEEPS = new Set(['trim', 'trimStart', 'trimEnd', 'toLowerCase', 'toUpperCase', 'toString', 'slice', 'splice', 'substring', 'substr', 'replace', 'replaceAll', 'padStart', 'padEnd', 'concat', 'normalize', 'split', 'join', 'filter', 'toSorted', 'sort', 'toReversed', 'reverse', 'at', 'pop', 'shift', 'find', 'findLast', 'flat', 'values', 'get', 'then', 'catch', 'finally'])
/** Functions that give back what they receive, written in another way. */
const REWRITES = new Set(['String', 'decodeURI', 'decodeURIComponent', 'encodeURI', 'encodeURIComponent', 'URL', 'Request', 'Set', 'Array'])
/** Of the ones of `Object`, `Promise`, `JSON` and `Array`, the ones that do the same. The keys of an object are names of the contract. */
const GATHERS = new Set(['Object.values', 'Object.entries', 'Object.fromEntries', 'Object.assign', 'Object.freeze', 'Promise.all', 'Promise.allSettled', 'Promise.any', 'Promise.race', 'JSON.stringify', 'JSON.parse', 'Array.from', 'Array.of', 'structuredClone'])
/** Names a function has when it stops what is not allowed. */
const REFUSES = /^(?:assert|ensure|check|valid|verif|guard|require|refuse|confer|garant|exig|recus)/i

/** A field whose name is only known at run time: `sets[key] = …`. */
const ANY = '*'

/** `text`: all the value is made of. `host`: only what says which computer answers at an address. */
type Part = 'text' | 'host'
interface Received {
  parameter: AstNode
  field: string | undefined
  part: Part
}
/** A text of the request, a row of the database, or what a function receives. */
type Origin = 'request' | 'row' | Received
type Origins = ReadonlySet<Origin>
const NOTHING: Origins = new Set()
const REQUEST: Origins = new Set(['request'])
const ROW: Origins = new Set(['row'])

/** Questions that only need the syntax. */
export function syntax(K: Record<string, number>) {
  const is = (node: AstNode | undefined, ...kinds: (number | undefined)[]): node is Found => !!node && kinds.includes(node.kind)
  const unwrap = (node: AstNode | undefined): AstNode | undefined => {
    let inner = node
    while (is(inner, K.ParenthesizedExpression, K.AsExpression, K.SatisfiesExpression, K.NonNullExpression, K.AwaitExpression)) inner = inner.expression
    return inner
  }
  const isFunction = (node: AstNode | undefined): node is Found => is(node, K.ArrowFunction, K.FunctionExpression, K.FunctionDeclaration, K.MethodDeclaration)
  const isText = (node: AstNode | undefined): node is Found => is(node, K.StringLiteral, K.NoSubstitutionTemplateLiteral)
  /** The last name: `url` in `input.body.url` and in `env['url']`. */
  const nameOf = (node: AstNode): string | undefined =>
    is(node, K.PropertyAccessExpression) ? node.name!.text : is(node, K.Identifier) ? node.text : is(node, K.ElementAccessExpression) && isText(node.argumentExpression) ? node.argumentExpression.text : undefined
  /** `input.query.sort`, whichever way it is written. */
  const chainOf = (node: AstNode | undefined): string | undefined => {
    const inner = unwrap(node)
    if (is(inner, K.Identifier)) return inner.text
    if (!is(inner, K.PropertyAccessExpression, K.ElementAccessExpression)) return undefined
    const [root, name] = [chainOf(inner.expression), nameOf(inner)]
    return root && name && `${root}.${name}`
  }
  /** A text put together, in order: what the code wrote, and the values between. */
  const piecesOf = (node: AstNode): (string | AstNode)[] => {
    const pieces: (string | AstNode)[] = []
    const pending: (string | AstNode)[] = [node]
    while (pending.length) {
      const next = pending.pop()!
      const inner = typeof next === 'string' ? next : unwrap(next)!
      if (typeof inner === 'string') pieces.push(inner)
      else if (isText(inner)) pieces.push(inner.text!)
      else if (is(inner, K.BinaryExpression) && inner.operatorToken!.kind === K.PlusToken) pending.push(inner.right!, inner.left!)
      else if (is(inner, K.TemplateExpression)) pending.push(...[inner.head!.text!, ...inner.templateSpans!.flatMap((span) => [span.expression!, span.literal!.text!])].reverse())
      else pieces.push(inner)
    }
    return pieces
  }
  /** What a function gives back. */
  const resultsOf = (fn: AstNode): AstNode[] => {
    if (fn.body && !is(fn.body, K.Block)) return [fn.body]
    const results: AstNode[] = []
    const look = (node: AstNode): void => {
      if (isFunction(node)) return
      if (is(node, K.ReturnStatement) && node.expression) results.push(node.expression)
      node.forEachChild(look)
    }
    fn.body?.forEachChild(look)
    return results
  }
  return { is, unwrap, isFunction, isText, nameOf, chainOf, piecesOf, resultsOf }
}

export function followValues({ view, functionAt, targetOf, real, calls, lists, asks }: Code) {
  const { checker, SyntaxKind: K } = view
  const { is, unwrap, isFunction, isText, nameOf, chainOf, piecesOf, resultsOf } = syntax(K)

  const results = new Map<AstNode, AstNode[]>()
  const givenBack = (fn: AstNode): AstNode[] => {
    if (!results.has(fn)) results.set(fn, resultsOf(fn))
    return results.get(fn)!
  }
  const places = new Map<AstNode, Promise<AstNode | undefined>>()
  /** Where a name of the application is introduced. */
  const declared = (node: AstNode): Promise<AstNode | undefined> => {
    let place = places.get(node)
    if (!place) {
      const short = is(node.parent, K.ShorthandPropertyAssignment) ? node.parent : undefined
      place = (short ? checker.getShorthandAssignmentValueSymbol(short) : checker.getSymbolAtLocation([node]).then(([symbol]) => symbol))
        .then((symbol) => symbol && real(symbol))
        .then((symbol) => symbol?.declarations[0]?.resolve())
      places.set(node, place)
    }
    return place
  }
  /** The function of the application a name leads to: `list` or `service.list`. */
  const functionOf = async (callee: AstNode | undefined): Promise<AstNode | undefined> => {
    const name = is(callee, K.PropertyAccessExpression) ? callee.name! : callee
    if (!name || !targetOf(name)) return undefined
    const declaration = await declared(name)
    const fn = isFunction(declaration) ? declaration : unwrap(declaration?.initializer)
    return isFunction(fn) ? fn : undefined
  }
  /** What the calls of a function put in one of its parameters. */
  const given = (parameter: AstNode): AstNode[] => {
    const position = parameter.parent!.parameters!.indexOf(parameter)
    const unit = functionAt(parameter.parent!)
    if (!unit) return []
    return [...(calls.get(unit) ?? []).map((call) => call.arguments?.[position]), ...((position === 0 && lists.get(unit)) || [])].filter((argument) => !!argument)
  }

  // ── What can be any text ─────────────────────────────────────────────
  const simple = Promise.all([checker.getStringType(), checker.getNumberType(), checker.getBooleanType(), checker.getBigIntType()])
  const free = new Map<number, Promise<boolean>>()
  /** Whether a value of the type can be any text. A number, an enum and a branded id cannot. */
  const isFree = (type: TsType): Promise<boolean> => {
    let answer = free.get(type.id)
    if (!answer) {
      answer = (async () => {
        const kinds = await simple
        const value = await checker.getNonNullableType(type)
        if (await checker.isTypeAssignableTo(kinds[0], value)) return true
        return !(await Promise.all(kinds.map((kind) => checker.isTypeAssignableTo(value, kind)))).some(Boolean)
      })()
      free.set(type.id, answer)
    }
    return answer
  }
  const canBeAnyText = async (node: AstNode): Promise<boolean> => {
    const [type] = await checker.getTypeAtLocation([node])
    return !type || isFree(type)
  }

  // ── What the code compares with something it knows before using ──────
  const saysHost = (node: AstNode | undefined): boolean => is(node, K.PropertyAccessExpression) && /^(?:host|hostname|origin)$/.test(node.name!.text!)
  /** What is right about the values in a condition when it answers `yes`. */
  const ensures = (condition: AstNode | undefined, yes: boolean): Set<string> => {
    const names = new Set<string>()
    const add = (value: AstNode | undefined): void => {
      const inner = unwrap(value)
      const name = chainOf(inner)
      if (name) names.add(name)
      // `url.host` says where `url` goes.
      if (!inner || !saysHost(inner)) return
      const root = unwrap(inner.expression)
      add(is(root, K.NewExpression) ? root.arguments?.[0] : root)
    }
    const node = unwrap(condition)
    if (!node) return names
    if (is(node, K.PrefixUnaryExpression) && node.operator === K.ExclamationToken) return ensures(node.operand, !yes)
    if (is(node, K.BinaryExpression)) {
      const operator = node.operatorToken!.kind
      if (operator === K.AmpersandAmpersandToken || operator === K.BarBarToken) {
        const [left, right] = [ensures(node.left, yes), ensures(node.right, yes)]
        return (operator === K.AmpersandAmpersandToken) === yes ? left.union(right) : left.intersection(right)
      }
      if (operator === K.InKeyword && yes) add(node.left)
      const same = operator === K.EqualsEqualsEqualsToken || operator === K.EqualsEqualsToken
      const other = operator === K.ExclamationEqualsEqualsToken || operator === K.ExclamationEqualsToken
      if (yes ? same : other) for (const side of [node.left, node.right]) if (saysHost(unwrap(side))) add(side)
      return names
    }
    if (!is(node, K.CallExpression)) return names
    const callee = node.expression!
    const method = is(callee, K.PropertyAccessExpression) ? callee.name!.text! : ''
    const known = unwrap(callee.expression)
    if (yes && (method === 'includes' || method === 'has')) add(node.arguments?.[0])
    if (yes && method === 'hasOwn') add(node.arguments?.[1])
    // A pattern that is not for the whole text lets the rest through.
    if (yes && method === 'test' && !(is(known, K.RegularExpressionLiteral) && !/^\/\^[\s\S]*\$\/\w*$/.test(known.text!))) add(node.arguments?.[0])
    if (yes && method === 'startsWith' && isText(node.arguments?.[0]) && /^https?:\/\/[^/]+\//.test(node.arguments[0].text!)) add(known)
    if (yes && method === 'endsWith' && saysHost(known)) add(known)
    // A function of the application says it in its own way.
    if (method ? targetOf(callee.name!) : !/^(?:isNaN|isFinite|parseInt|parseFloat|Boolean|Number|String)$/.test(callee.text ?? '')) node.arguments?.forEach(add)
    return names
  }
  const leaves = (statement: AstNode | undefined): boolean =>
    is(statement, K.Block) ? leaves(statement.statements?.at(-1)) : is(statement, K.ThrowStatement, K.ReturnStatement, K.ContinueStatement, K.BreakStatement)
  /** Whether the code only gets to this use of the value after looking at it: `COLUMNS.includes(sort) ? sort : 'title'`. */
  const isChecked = (use: AstNode): boolean => {
    const name = chainOf(use)
    if (!name) return false
    for (let child = use, parent = use.parent; parent; child = parent, parent = parent.parent) {
      if (is(parent, K.ConditionalExpression) && child !== parent.condition && ensures(parent.condition, child === parent.whenTrue).has(name)) return true
      if (is(parent, K.IfStatement) && child !== parent.expression && ensures(parent.expression, child === parent.thenStatement).has(name)) return true
      if (is(parent, K.BinaryExpression) && child === parent.right && parent.operatorToken!.kind === K.AmpersandAmpersandToken && ensures(parent.left, true).has(name)) return true
      for (const before of parent.statements ?? []) {
        if (before === child) break
        if (is(before, K.IfStatement) && (leaves(before.thenStatement) || setsIn(before.thenStatement!, name)) && ensures(before.expression, false).has(name)) return true
        const call = is(before, K.ExpressionStatement) ? unwrap(before.expression) : undefined
        if (is(call, K.CallExpression) && REFUSES.test(nameOf(call.expression!) ?? '') && call.arguments!.some((argument) => chainOf(argument) === name || chainOf(argument)?.startsWith(`${name}.`))) return true
      }
    }
    return false
  }
  /** `if (!COLUMNS.includes(sort)) sort = 'title'` */
  const setsIn = (node: AstNode, name: string): boolean => {
    if (is(node, K.BinaryExpression) && node.operatorToken!.kind === K.EqualsToken && chainOf(node.left) === name) return true
    let yes = false
    node.forEachChild((child) => {
      yes ||= setsIn(child, name)
    })
    return yes
  }

  // ── What is put in a variable after it is made ───────────────────────
  interface Write {
    name: AstNode
    field: string | undefined
    value: AstNode
    /** It goes at the end of what was there. */
    adds: boolean
  }
  const written = new Map<AstNode, Map<string, Write[]>>()
  const writesNear = (declaration: AstNode): readonly Write[] => {
    let scope = declaration
    while (scope.parent && !isFunction(scope)) scope = scope.parent
    let names = written.get(scope)
    if (!names) {
      names = new Map()
      const put = (name: AstNode | undefined, write: Omit<Write, 'name'>) => is(name, K.Identifier) && names!.set(name.text!, [...(names!.get(name.text!) ?? []), { name, ...write }])
      const look = (node: AstNode): void => {
        const callee = is(node, K.CallExpression) ? node.expression : undefined
        const operator = is(node, K.BinaryExpression) ? node.operatorToken!.kind : undefined
        if (operator !== undefined && [K.EqualsToken, K.PlusEqualsToken, K.BarBarEqualsToken, K.QuestionQuestionEqualsToken].includes(operator)) {
          const left = unwrap(node.left)!
          const inside = is(left, K.PropertyAccessExpression, K.ElementAccessExpression)
          put(inside ? unwrap(left.expression) : left, { field: inside ? (nameOf(left) ?? ANY) : undefined, value: node.right!, adds: operator === K.PlusEqualsToken })
        }
        if (is(callee, K.PropertyAccessExpression) && /^(?:push|unshift|add)$/.test(callee.name!.text!)) for (const value of node.arguments!) put(unwrap(callee.expression), { field: undefined, value, adds: false })
        node.forEachChild(look)
      }
      scope.forEachChild(look)
      written.set(scope, names)
    }
    return names.get(declaration.name?.text ?? '') ?? []
  }

  // ── Origins ──────────────────────────────────────────────────────────
  const known = new Map<AstNode, Map<string, Origins>>()
  let deep = 0
  /** Each question is answered once. While it has no answer, asking again adds nothing: that is a function that calls itself. */
  const once = async (node: AstNode, field: string | undefined, part: Part, read: () => Promise<Origins>): Promise<Origins> => {
    const key = `${part} ${field ?? ''}`
    const answers = known.get(node) ?? new Map<string, Origins>()
    known.set(node, answers)
    const before = answers.get(key)
    if (before || deep > 300) return before ?? NOTHING
    answers.set(key, NOTHING)
    deep++
    try {
      const found = await read()
      answers.set(key, found)
      return found
    } finally {
      deep--
    }
  }
  const receipts = new Map<AstNode, Map<string, Origins>>()
  const received = (parameter: AstNode, field: string | undefined, part: Part): Origins => {
    const fields = receipts.get(parameter) ?? new Map<string, Origins>()
    receipts.set(parameter, fields)
    const key = `${part} ${field ?? ''}`
    if (!fields.has(key)) fields.set(key, new Set([{ parameter, field, part }]))
    return fields.get(key)!
  }
  const together = async (values: Iterable<AstNode | undefined>, field: string | undefined, part: Part): Promise<Origins> => {
    const all = new Set<Origin>()
    for (const value of values) for (const origin of await originsOf(value, field, part)) all.add(origin)
    return all
  }
  /** What an expression is made of, or one field of it. */
  const originsOf = async (node: AstNode | undefined, field: string | undefined, part: Part): Promise<Origins> => {
    const inner = unwrap(node)
    return inner ? once(inner, field, part, () => read(inner, field, part)) : NOTHING
  }
  /** The pieces of a text put together. The first ones may be all of the address, or only its start. */
  const pieces = async (node: AstNode, part: Part): Promise<Origins> => {
    const all = new Set<Origin>()
    let before = ''
    for (const piece of piecesOf(node)) {
      if (typeof piece === 'string') {
        before += piece
        continue
      }
      // `https://api.example.org/…` and `/v1/…`: what comes next cannot change who answers.
      if (part === 'host' && /^(?:[a-z][\w+.-]*:)?\/\/[^/?#]*[/?#]|^(?!\/\/)[^:]*[/?#]/i.test(before)) break
      const start = before === ''
      const constant = start ? await textOf(piece) : undefined
      before += constant ?? (start ? 'x://x' : 'x')
      if (constant === undefined && (await canBeAnyText(piece))) for (const origin of await originsOf(piece, undefined, start ? part : 'text')) all.add(origin)
    }
    return all
  }
  /** The text of a name of the code: `const API = 'https://api.example.org/v1'`. */
  const textOf = async (node: AstNode): Promise<string | undefined> => {
    const inner = unwrap(node)
    if (!is(inner, K.Identifier)) return undefined
    const declaration = await declared(inner)
    const value = is(declaration, K.VariableDeclaration) ? unwrap(declaration.initializer) : undefined
    return isText(value) && !writesNear(declaration!).length ? value.text : undefined
  }
  const read = async (node: AstNode, field: string | undefined, part: Part): Promise<Origins> => {
    switch (node.kind) {
      case K.TemplateExpression:
        return pieces(node, part)
      case K.ConditionalExpression:
        return together([node.whenTrue, node.whenFalse], field, part)
      case K.BinaryExpression:
        switch (node.operatorToken!.kind) {
          case K.PlusToken:
            return pieces(node, part)
          case K.QuestionQuestionToken:
          case K.BarBarToken:
            return together([node.left, node.right], field, part)
          case K.AmpersandAmpersandToken:
          case K.EqualsToken:
          case K.CommaToken:
            return originsOf(node.right, field, part)
        }
        return NOTHING
      case K.ObjectLiteralExpression: {
        const own = (node.properties ?? []).filter((property) => !is(property, K.SpreadAssignment))
        const spread = (node.properties ?? []).filter((property) => is(property, K.SpreadAssignment)).map((property) => property.expression)
        const valueOf = (property: AstNode) => (is(property, K.ShorthandPropertyAssignment) ? property.name : property.initializer)
        if (field === undefined) return together([...own.map(valueOf), ...spread], undefined, part)
        const one = own.find((property) => property.name?.text === field)
        return one ? originsOf(valueOf(one), undefined, part) : together(spread, field, part)
      }
      case K.ArrayLiteralExpression: {
        const elements = node.elements ?? []
        const one = /^\d+$/.test(field ?? '') && !elements.some((element) => is(element, K.SpreadElement)) ? elements[Number(field)] : undefined
        return one ? originsOf(one, undefined, part) : together(elements, field, part)
      }
      case K.SpreadElement:
        return originsOf(node.expression, field, part)
      case K.TaggedTemplateExpression:
        return asks.has(node) ? ROW : NOTHING
      case K.ElementAccessExpression:
      case K.PropertyAccessExpression:
        // The path of an address starts with `/`, whoever sent it.
        if (isChecked(node) || (part === 'host' && /^(?:pathname|search|hash)$/.test(nameOf(node) ?? ''))) return NOTHING
        return originsOf(node.expression, nameOf(node) ?? field, part)
      case K.Identifier: {
        if (isChecked(node)) return NOTHING
        const declaration = await declared(node)
        return declaration ? introduced(declaration, field, part) : NOTHING
      }
      case K.NewExpression:
      case K.CallExpression:
        return asks.has(node) ? ROW : called(node, field, part)
    }
    return NOTHING
  }
  /** What a function gives back when it receives these arguments. */
  const resultOf = async (fn: AstNode, args: readonly (AstNode | undefined)[], field: string | undefined, part: Part): Promise<Origins> => {
    const all = new Set<Origin>()
    for (const origin of await together(givenBack(fn), field, part)) {
      if (typeof origin === 'string' || origin.parameter.parent !== fn) all.add(origin)
      else for (const next of await originsOf(args[fn.parameters!.indexOf(origin.parameter)], origin.field, origin.part)) all.add(next)
    }
    return all
  }
  const called = async (call: AstNode, field: string | undefined, part: Part): Promise<Origins> => {
    const callee = call.expression!
    const args = call.arguments ?? []
    const fn = await functionOf(callee)
    if (fn) return resultOf(fn, args, field, part)
    const name = is(callee, K.PropertyAccessExpression) ? `${chainOf(callee.expression) ?? ''}.${callee.name!.text}` : (callee.text ?? '')
    if (REWRITES.has(name)) {
      // The path given to `new URL(path, base)` changes the host when it is a whole address.
      if (part === 'host') return (await pieces(args[0] ?? call, part)).union(await originsOf(args[1], undefined, part))
      return originsOf(args[0], undefined, part)
    }
    if (GATHERS.has(name)) {
      if (name === 'Object.entries' && field === '0') return NOTHING
      const made = args.find(isFunction)
      return made && name === 'Array.from' ? together(givenBack(made), field, part) : together(args, field === '1' && name === 'Object.entries' ? undefined : field, part)
    }
    if (is(callee, K.PropertyAccessExpression)) {
      const method = callee.name!.text!
      const [first] = args
      if (method === 'map' || method === 'flatMap') {
        if (isFunction(first)) return together(givenBack(first), field, part)
        const one = await functionOf(first)
        return one ? resultOf(one, [callee.expression], field, part) : originsOf(callee.expression, field, part)
      }
      if (method === 'reduce' && isFunction(first)) return together([...givenBack(first), args[1]], field, part)
      if (method === 'entries') return field === '0' ? NOTHING : originsOf(callee.expression, undefined, part)
      // `q.replace(/[^a-z]/g, '')` leaves only what the code lets through.
      if (method.startsWith('replace') && is(first, K.RegularExpressionLiteral) && first.text!.startsWith('/[^')) return NOTHING
      if (KEEPS.has(method)) return together([callee.expression, ...(method === 'concat' || method === 'join' ? args : [])], field, part)
    }
    // `transaction(async () => …)` gives back what the function does.
    return together(args.filter((argument) => isFunction(argument)).flatMap(givenBack), field, part)
  }
  /** The handler of a route or page: its first parameter brings the request. */
  const isHandler = (fn: AstNode): boolean => {
    const property = is(fn, K.MethodDeclaration) ? fn : fn.parent
    return property?.name?.text === 'handler' && /^define(?:Route|Page)$/.test(property.parent?.parent?.expression?.text ?? '')
  }
  /** What a name has, from where it is introduced. */
  const introduced = (declaration: AstNode, field: string | undefined, part: Part): Promise<Origins> => once(declaration, field, part, async () => {
    if (is(declaration, K.Parameter)) {
      const fn = declaration.parent!
      const position = fn.parameters!.indexOf(declaration)
      if (isHandler(fn)) return position === 0 && field === 'input' ? REQUEST : NOTHING
      const call = fn.parent
      const callee = is(call, K.CallExpression) ? call.expression : undefined
      if (is(callee, K.PropertyAccessExpression)) {
        const method = callee.name!.text!
        if (method === 'reduce') return position < 2 ? originsOf(position ? callee.expression : call!.arguments![1], field, part) : NOTHING
        if (method === 'from') return position === 0 ? originsOf(call!.arguments![0], field, part) : NOTHING
        if (EACH.has(method) || method === 'then') return position === 0 ? originsOf(callee.expression, field, part) : NOTHING
      }
      return received(declaration, field, part)
    }
    if (is(declaration, K.VariableDeclaration)) {
      const loop = declaration.parent?.parent
      const all = new Set<Origin>(await originsOf(is(loop, K.ForOfStatement) ? loop.expression : declaration.initializer, field, part))
      for (const write of writesNear(declaration)) {
        if (write.field !== undefined && write.field !== ANY && field !== undefined && write.field !== field) continue
        // Neither the path nor the search of an address changes who answers.
        if (part === 'host' && (write.adds || (write.field !== undefined && !/^(?:host|hostname|href)$/.test(write.field)))) continue
        if ((await declared(write.name)) !== declaration) continue
        for (const origin of await originsOf(write.value, write.field === undefined ? field : undefined, part)) all.add(origin)
      }
      return all
    }
    if (!is(declaration, K.BindingElement)) return NOTHING
    // `{ input: { query: { sort } } }`: what is outermost says what it is a field of.
    let top = declaration
    while (is(top.parent?.parent, K.BindingElement)) top = top.parent.parent
    const pattern = top.parent!
    const name = is(pattern, K.ArrayBindingPattern) ? String(pattern.elements!.indexOf(top)) : (top.propertyName?.text ?? (top.dotDotDotToken ? undefined : top.name?.text))
    const from = pattern.parent!
    return is(from, K.Parameter, K.VariableDeclaration) ? introduced(from, name, part) : NOTHING
  })

  /** Whether any part of the value starts there. */
  const comesFrom = async (node: AstNode, start: 'request' | 'row', part: Part = 'text'): Promise<boolean> => {
    const pending = [...(await originsOf(node, undefined, part))]
    const seen = new Set(pending)
    for (const origin of pending) {
      if (origin === start) return true
      if (typeof origin === 'string') continue
      for (const argument of given(origin.parameter)) {
        for (const next of await originsOf(argument, origin.field, origin.part)) {
          if (seen.has(next)) continue
          seen.add(next)
          pending.push(next)
        }
      }
    }
    return false
  }

  // ── Lists the code wrote ─────────────────────────────────────────────
  const fixed = new Map<AstNode, boolean>()
  /** Whether a list is written in the code: it does not grow with the data. */
  const isFixed = async (node: AstNode | undefined): Promise<boolean> => {
    const inner = unwrap(node)
    if (!inner) return false
    const before = fixed.get(inner)
    if (before !== undefined) return before
    fixed.set(inner, false)
    const answer = await isWritten(inner)
    fixed.set(inner, answer)
    return answer
  }
  const every = async (nodes: readonly (AstNode | undefined)[]): Promise<boolean> => {
    for (const node of nodes) if (!(await isFixed(node))) return false
    return nodes.length > 0
  }
  /** `parts.push('x')` adds one. In a loop, it adds as many as the loop has, and a spread as many as its list. */
  const staysSmall = async (write: Write, declaration: AstNode): Promise<boolean> => {
    if (write.field !== undefined) return true
    const spread = is(write.value, K.SpreadElement)
    const whole = write.value.parent!
    if (spread || is(whole, K.BinaryExpression)) return isFixed(spread ? write.value.expression : write.value)
    for (let child = whole, parent = whole.parent; parent && parent !== declaration.parent?.parent?.parent; child = parent, parent = parent.parent) {
      if (is(parent, K.ForStatement, K.WhileStatement, K.DoStatement)) return false
      if (is(parent, K.ForOfStatement, K.ForInStatement) && child === parent.statement) return isFixed(parent.expression)
      const callee = is(parent, K.CallExpression) && isFunction(child) ? parent.expression : undefined
      if (is(callee, K.PropertyAccessExpression) && EACH.has(callee.name!.text!)) return isFixed(callee.expression)
    }
    return true
  }
  const isWritten = async (node: AstNode): Promise<boolean> => {
    if (is(node, K.ObjectLiteralExpression)) return !(node.properties ?? []).some((property) => is(property, K.SpreadAssignment))
    if (is(node, K.ArrayLiteralExpression)) {
      const spread = (node.elements ?? []).filter((element) => is(element, K.SpreadElement))
      return !spread.length || every(spread.map((element) => element.expression))
    }
    if (is(node, K.ConditionalExpression)) return every([node.whenTrue, node.whenFalse])
    if (is(node, K.NewExpression)) return /^(?:Set|Map|Array)$/.test(node.expression!.text ?? '') && (!node.arguments?.length || isFixed(node.arguments[0]))
    if (is(node, K.CallExpression)) {
      const fn = await functionOf(node.expression)
      if (fn) return every(givenBack(fn))
      const callee = node.expression!
      if (!is(callee, K.PropertyAccessExpression)) return false
      const root = unwrap(callee.expression)!
      if (root.text === 'Object') return isFixed(node.arguments?.[0])
      // `Array.from({ length: 7 })`
      if (root.text === 'Array') return isFixed(node.arguments?.[0])
      return (KEEPS.has(callee.name!.text!) || EACH.has(callee.name!.text!) || /^(?:keys|entries)$/.test(callee.name!.text!)) && isFixed(root)
    }
    if (!is(node, K.Identifier, K.PropertyAccessExpression)) return false
    const root = is(node, K.PropertyAccessExpression) ? unwrap(node.expression) : undefined
    if (is(root, K.Identifier) && /^(?:options|enum)$/.test(node.name!.text!)) {
      // `z.enum(['a', 'b']).options`
      const schema = unwrap((await declared(root))?.initializer)
      if (is(schema, K.CallExpression) && /^(?:enum|literal|nativeEnum)$/.test(nameOf(schema.expression!) ?? '')) return true
    }
    const declaration = await declared(node.name ?? node)
    if (is(declaration, K.EnumDeclaration)) return true
    if (is(declaration, K.Parameter)) return every(given(declaration))
    if (is(declaration, K.PropertyAssignment)) return isFixed(declaration.initializer)
    if (!is(declaration, K.VariableDeclaration) || !(await isFixed(declaration.initializer))) return false
    for (const write of writesNear(declaration)) if ((await declared(write.name)) === declaration && !(await staysSmall(write, declaration))) return false
    return true
  }

  return { comesFrom, declared, given, isFixed, isFree, canBeAnyText }
}
