import { existsSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import type { Diagnostic } from '@fellowframework/core'
import { isPage, withoutComments, type CodeEntry, type CodeQuery, type Project, type RowField, type SentAs, type SystemCode, type ValueKind } from '@fellowframework/core/project'
import { ANSWERED_AT } from './allow'
import { type Asking, EACH } from './origins'
import { propsFindings } from './props'
import { readRisks } from './risks'
import { TypeApiUnavailable, openTypes, type AstNode, type ProjectView, type TsSymbol, type TsType, type TypeService } from './types'

/**
 * Reads what the application asks of the database, and from where: every query with the row type it promises, and what
 * each route, page, schedule, job and workflow reaches through the functions it calls. Names are resolved by the
 * compiler, so a renamed import, a namespace, a re-export or a dynamic import lead to the same function.
 */

/** Not the application's own source: dependencies, build output and tests, which may query wrong on purpose. */
const LEFT_OUT = /(?:^|\/)(?:node_modules|dist|tests?|\.[^/]+)\/|\.test\.ts$|\.d\.ts$/

/** Methods of Zod that receive an object with the names of a contract, not with values. */
const CONTRACT = new Set(['object', 'strictObject', 'looseObject', 'extend', 'safeExtend', 'pick', 'omit', 'partial', 'required'])

/** Framework functions that run their second argument inside a tenant. */
const OPENS_TENANT = ['runAsTenant', 'runAsServedTenant', 'runWithEnvelope', 'runWithContext'] as const
const FRAMEWORK = [...OPENS_TENANT, 'sql', 'query', 'transaction', 'audit', 'dispatch', 'startWorkflow', 'emitEvent'] as const
type FrameworkName = (typeof FRAMEWORK)[number]

/** An argument of a call: what is written inside it runs when the called function decides. */
interface Argument {
  callee: AstNode
  position: number
  all: readonly AstNode[]
}

interface Reference {
  node: AstNode
  within: readonly Argument[]
}

/** A function, method or module-level value: what other code can refer to. */
interface Unit extends Asking {
  parameters: Map<string, number>
  references: Reference[]
  queries: { index: number; within: readonly Argument[] }[]
  asked: { node: AstNode; text: string; whole: boolean }[]
  /** It sets `app.tenant_id` itself. */
  bindsTenant: boolean
}

/** Names through which code finds out who is calling. */
const WHO = new Set(['identity', 'useIdentity', 'getContext', 'hasPermission', 'authorize', 'can', 'abilities'])
// `select … for update skip locked` changes nothing.
const WRITES = /^\s*(?:insert|update|delete|merge)\b|^\s*with\b[\s\S]*(?:\binsert\s+into|(?<!\bfor\s+(?:no\s+key\s+)?)\bupdate|\bdelete\s+from)\s+["$\w]/i

type Target = { unit: Unit } | { framework: FrameworkName }

/** `code` is null when the compiler cannot read the project, and `reason` says why. `risks`: what the code alone shows. */
export async function systemCode(project: Project): Promise<{ code: SystemCode | null; reason: string; risks: Diagnostic[] }> {
  let types: TypeService | undefined
  try {
    types = await openTypes(project.root)
    const { code, risks } = await types.read((view) => readProject(view, project))
    return { code, risks: [...risks, ...(await propsFindings(types, project))], reason: '' }
  } catch (cause) {
    return { code: null, risks: [], reason: cause instanceof TypeApiUnavailable ? cause.diagnostic.message.replace(/\.$/, '') : `the code could not be read (${(cause as Error).message})` }
  } finally {
    await types?.close()
  }
}

async function readProject(view: ProjectView, project: Project): Promise<{ code: SystemCode; risks: Diagnostic[] }> {
  const { root, program, checker, SyntaxKind: K, SymbolFlags, TypeFlags } = view
  // A route may be called `sending.test.ts`, and is no test.
  const contractFiles = new Set(project.modules.flatMap((module) => [...module.listeners, ...[...module.routes, ...module.schedules, ...module.jobs, ...module.workflows].map((item) => item.file)]))
  const names = (await program.getSourceFileNames()).filter((file) => file.startsWith(`${root}/`) && file.endsWith('.ts') && (contractFiles.has(relative(root, file)) || !LEFT_OUT.test(relative(root, file))))
  const sources = (await Promise.all(names.map(async (file) => ({ file: relative(root, file), source: await program.getSourceFile(file) })))).filter((entry): entry is { file: string; source: AstNode } => !!entry.source)

  // ── One pass over the syntax: units, references, queries ─────────────
  const units = new Map<AstNode, Unit>()
  const files = new Map<string, AstNode>()
  /** Names that can lead to a unit or to the framework. Other identifiers are local values. */
  const known = new Set<string>()
  /** Second names of something else: `const { list: all } = documents`, `const draw = pdf.render`. */
  const aliases: { of: string; name: string }[] = []
  const listeners: { event: AstNode; unit: Unit }[] = []
  const templates: { node: AstNode; text: string; values: AstNode[]; file: string; source: AstNode }[] = []
  const texts: { node: AstNode; file: string; source: AstNode; unit: Unit; within: readonly Argument[] }[] = []
  const indexes = new Map<AstNode, number>()
  let here: { file: string; source: AstNode }

  const unwrap = (node: AstNode | undefined): AstNode | undefined => {
    let inner = node
    while (inner && (inner.kind === K.ParenthesizedExpression || inner.kind === K.AsExpression || inner.kind === K.SatisfiesExpression || inner.kind === K.NonNullExpression)) inner = inner.expression
    return inner
  }
  const functionOf = (node: AstNode | undefined): AstNode | undefined => {
    const inner = unwrap(node)
    return inner && (inner.kind === K.ArrowFunction || inner.kind === K.FunctionExpression) ? inner : undefined
  }
  const objectOf = (node: AstNode | undefined): AstNode | undefined => {
    const inner = unwrap(node)
    return inner?.kind === K.ObjectLiteralExpression ? inner : undefined
  }
  const identifier = (node: AstNode | undefined): string | undefined => (node && node.kind === K.Identifier ? node.text : undefined)
  /** Names a parameter or a destructuring introduces. */
  const bound = (name: AstNode | undefined): string[] =>
    !name ? [] : name.kind === K.Identifier ? [name.text!] : (name.elements ?? []).flatMap((element) => bound(element.name))

  const declare = (node: AstNode, name: string, fn?: AstNode): Unit => {
    const unit: Unit = { name, file: here.file, parameters: new Map(), references: [], queries: [], asked: [], bindsTenant: false }
    fn?.parameters?.forEach((parameter, position) => bound(parameter.name).forEach((text) => unit.parameters.set(text, position)))
    units.set(node, unit)
    known.add(name)
    return unit
  }
  const readFunction = (fn: AstNode, unit: Unit): void => {
    fn.forEachChild((child) => {
      if (child === fn.name) return
      const object = fn.kind === K.ArrowFunction ? objectOf(child) : undefined
      if (object) readObject(object, unit, [])
      else visit(child, unit, [])
    })
  }
  /** A name for something that exists already (`listNotes`, `pdf.render`): it runs nothing where it is written. */
  const isName = (node: AstNode | undefined): node is AstNode => !!node && (node.kind === K.Identifier || node.kind === K.PropertyAccessExpression)
  const alias = (value: AstNode, name: string, unit: Unit, within: readonly Argument[]): void => {
    aliases.push({ of: (value.name ?? value).text!, name })
    if (value.expression) visit(value.expression, unit, within)
  }
  /**
   * An object other code reaches into (`service.list()`): each function in it is a unit of its own, and the rest runs
   * where the object is written. `lasting`: an object of the module, whose values other files use too.
   */
  const readObject = (object: AstNode, unit: Unit, within: readonly Argument[], lasting = false): void => {
    for (const property of object.properties ?? []) {
      const fn = property.kind === K.MethodDeclaration ? property : functionOf(property.initializer)
      const name = property.name?.text ?? ''
      const value = unwrap(property.initializer)
      const nested = objectOf(value)
      if (fn) readFunction(fn, declare(property, name, fn))
      else if (nested) readObject(nested, unit, within, lasting)
      else if (isName(value)) alias(value, name, unit, within)
      else if (value) {
        visit(value, unit, within)
        // `list: cached(async () => …)`
        if (lasting) visit(value, declare(property, name), [])
      } else if (property.kind !== K.ShorthandPropertyAssignment) visit(property, unit, within)
    }
  }

  const visit = (node: AstNode, unit: Unit, within: readonly Argument[]): void => {
    // Types say nothing about what runs.
    if (node.kind >= K.FirstTypeNode! && node.kind <= K.LastTypeNode!) return
    const inside = (child: AstNode | undefined) => child && visit(child, unit, within)
    switch (node.kind) {
      case K.InterfaceDeclaration:
      case K.TypeAliasDeclaration:
      case K.TypeParameter:
      case K.ExportDeclaration:
        return
      case K.ImportDeclaration: {
        const collect = (child: AstNode): void => (child.kind === K.Identifier ? void known.add(child.text!) : child.forEachChild(collect))
        node.forEachChild(collect)
        return
      }
      case K.FunctionDeclaration:
        return readFunction(node, declare(node, node.name?.text ?? 'default', node))
      case K.ClassDeclaration: {
        const own = declare(node, node.name?.text ?? 'default')
        node.forEachChild((child) => {
          if (child === node.name) return
          const fn = child.kind === K.MethodDeclaration || child.kind === K.GetAccessor || child.kind === K.SetAccessor ? child : child.kind === K.PropertyDeclaration ? functionOf(child.initializer) : undefined
          if (fn) readFunction(fn, declare(child, child.name?.text ?? '', fn))
          else visit(child, own, [])
        })
        return
      }
      case K.VariableDeclaration: {
        const fn = functionOf(node.initializer)
        const name = identifier(node.name)
        if (name === undefined) {
          inside(node.name)
          return inside(node.initializer)
        }
        if (fn) return readFunction(fn, declare(node, name, fn))
        // A value inside a function is computed when the function runs; one of the module is what other files refer to.
        const owner = node.parent?.parent?.parent === here.source ? declare(node, name) : unit
        const lasting = owner !== unit
        const value = unwrap(node.initializer)
        const object = objectOf(value)
        if (object) return readObject(object, owner, lasting ? [] : within, lasting)
        if (isName(value) && !lasting) return alias(value, name, unit, within)
        if (value) visit(value, owner, lasting ? [] : within)
        return
      }
      case K.ExportAssignment: {
        const own = declare(node, 'default')
        const object = objectOf(node.expression)
        if (object) readObject(object, own, [], true)
        else if (node.expression) visit(node.expression, own, [])
        return
      }
      case K.ReturnStatement: {
        const object = within.length === 0 ? objectOf(node.expression) : undefined
        return object ? readObject(object, unit, []) : inside(node.expression)
      }
      case K.Parameter:
      case K.PropertyDeclaration:
      case K.PropertyAssignment:
        return inside(node.initializer)
      case K.BindingElement: {
        const name = identifier(node.name)
        if (name) aliases.push({ of: node.propertyName?.text ?? name, name })
        else inside(node.name)
        return inside(node.initializer)
      }
      case K.TaggedTemplateExpression: {
        const template = node.template!
        const spans = template.templateSpans ?? []
        if (known.has(identifier(node.tag) ?? '')) {
          const text = spans.length ? template.head!.text! + spans.map((span, index) => `$${index + 1}${span.literal!.text}`).join('') : template.text!
          templates.push({ node, text, values: spans.map((span) => span.expression!), ...here })
          texts.push({ node, ...here, unit, within })
        }
        inside(node.tag)
        for (const span of spans) inside(span.expression)
        return
      }
      case K.CallExpression:
      case K.NewExpression: {
        const callee = node.expression!
        const all = node.arguments ?? []
        inside(callee)
        if (callee.kind === K.Identifier && callee.text === 'onEvent' && all.length > 1) {
          const fn = functionOf(all[1])
          const handler = declare(all[1]!, 'listener', fn)
          if (fn) readFunction(fn, handler)
          else visit(all[1]!, handler, [])
          listeners.push({ event: all[0]!, unit: handler })
          return inside(all[0])
        }
        if (callee.kind === K.Identifier && callee.text === 'query') texts.push({ node, ...here, unit, within })
        all.forEach((argument, position) => visit(argument, unit, [...within, { callee, position, all }]))
        return
      }
      case K.PropertyAccessExpression:
        unit.references.push({ node: node.name!, within })
        return inside(node.expression)
      case K.Identifier:
        unit.references.push({ node, within })
        return
      case K.ShorthandPropertyAssignment:
        unit.references.push({ node, within })
        return
      default:
        node.forEachChild((child) => visit(child, unit, within))
    }
  }
  for (const { file, source } of sources) {
    here = { file, source }
    files.set(file, source)
    const own = declare(source, file)
    source.forEachChild((child) => visit(child, own, []))
  }
  for (let before = -1; before !== known.size; ) {
    before = known.size
    for (const { of, name } of aliases) if (known.has(of)) known.add(name)
  }

  // ── Names to functions, through the compiler ─────────────────────────
  const paths = new Set(names.flatMap((file) => [file, file.toLowerCase()]))
  const index = await checker.getSymbolOfSourceFile(Bun.resolveSync('@fellowframework/core', root)).catch(() => undefined)
  const real = async (symbol: TsSymbol): Promise<TsSymbol> => (symbol.flags & SymbolFlags.Alias! ? checker.getAliasedSymbol(symbol) : symbol)
  const framework = new Map<number, FrameworkName>()
  if (index) {
    await Promise.all(FRAMEWORK.map(async (name) => {
      const symbol = await checker.getMemberInModuleExports(index, name)
      if (symbol) framework.set((await real(symbol)).id, name)
    }))
  }
  const unitAt = (node: AstNode | undefined): Unit | undefined => {
    // The unit of `const list = async () => …` is the variable, and a signature is declared by the function.
    for (let at = node; at; at = at.parent) {
      const unit = units.get(at)
      if (unit) return unit
      if (at !== node && at.kind !== K.ParenthesizedExpression && at.kind !== K.AsExpression && at.kind !== K.SatisfiesExpression) return undefined
    }
    return undefined
  }
  /** Declarations that only give a name to a function declared elsewhere: the type says which. */
  const named = new Set([K.BindingElement, K.VariableDeclaration, K.PropertyAssignment, K.ShorthandPropertyAssignment])
  const targets = new Map<AstNode, Target>()
  const followed = new Map<number, Promise<Target | 'by type' | undefined>>()
  const follow = (symbol: TsSymbol): Promise<Target | 'by type' | undefined> => {
    let found = followed.get(symbol.id)
    if (!found) {
      found = (async () => {
        const resolved = await real(symbol)
        const name = framework.get(resolved.id)
        if (name) return { framework: name }
        for (const declaration of resolved.declarations) {
          if (!paths.has(declaration.path)) continue
          const node = await declaration.resolve()
          const unit = node && units.get(node)
          if (unit) return { unit }
          if (named.has(declaration.kind)) return 'by type'
        }
        return undefined
      })()
      followed.set(symbol.id, found)
    }
    return found
  }
  const references = [...units.values()].flatMap((unit) => unit.references.map((reference) => reference.node))
  const shorthand = references.filter((node) => node.kind === K.ShorthandPropertyAssignment && known.has(node.name!.text!))
  const nodes = references.filter((node) => node.kind !== K.ShorthandPropertyAssignment && known.has(node.text!))
  const symbols = nodes.length ? await checker.getSymbolAtLocation(nodes) : []
  const byType: AstNode[] = []
  await Promise.all([
    ...nodes.map(async (node, position) => {
      const symbol = symbols[position]
      const target = symbol && (await follow(symbol))
      if (target === 'by type') byType.push(node)
      else if (target) targets.set(node, target)
    }),
    ...shorthand.map(async (node) => {
      const symbol = await checker.getShorthandAssignmentValueSymbol(node)
      const target = symbol && (await follow(symbol))
      if (target === 'by type') byType.push(node.name!)
      else if (target) targets.set(node, target)
    }),
  ])
  // `const { render } = await import('./pdf')`: the variable says nothing, and its type says which function it is.
  if (byType.length) {
    const typesAt = await checker.getTypeAtLocation(byType)
    await Promise.all(byType.map(async (node, position) => {
      const [signature] = await checker.getSignaturesOfType(typesAt[position]!, 0)
      const declaration = signature?.declaration
      const unit = declaration && paths.has(declaration.path) ? unitAt(await declaration.resolve()) : undefined
      const parent = node.parent
      if (unit) targets.set(parent && parent.kind === K.ShorthandPropertyAssignment ? parent : node, { unit })
    }))
  }
  const calleeOf = (callee: AstNode): Target | undefined => targets.get(callee.kind === K.PropertyAccessExpression ? callee.name! : callee)
  const calls = (argument: Argument): FrameworkName | undefined => {
    const target = calleeOf(argument.callee)
    return target && 'framework' in target ? target.framework : undefined
  }

  // ── Queries: text, values and the row type ───────────────────────────
  const starts = new Map<AstNode, number[]>()
  const lineOf = (source: AstNode, position: number): number => {
    let lines = starts.get(source)
    if (!lines) {
      lines = [0]
      for (let at = source.text!.indexOf('\n'); at !== -1; at = source.text!.indexOf('\n', at + 1)) lines.push(at + 1)
      starts.set(source, lines)
    }
    return lines.findLastIndex((start) => start <= position) + 1
  }
  const base = Object.fromEntries(await Promise.all([
    checker.getBooleanType().then((type) => ['boolean', type] as const),
    checker.getNumberType().then((type) => ['number', type] as const),
    checker.getStringType().then((type) => ['string', type] as const),
    checker.getBigIntType().then((type) => ['bigint', type] as const),
    checker.resolveName('Date', SymbolFlags.Interface!).then(async (symbol) => ['date', symbol && (await checker.getDeclaredTypeOfSymbol(symbol))] as const),
  ])) as Record<'boolean' | 'number' | 'string' | 'bigint' | 'date', TsType>
  const fits = async (type: TsType, kind: keyof typeof base) => (await checker.isTypeAssignableTo(type, base[kind])) || (await checker.isTypeAssignableTo(base[kind], type))
  const once = <T>(work: (type: TsType) => Promise<T>) => {
    const done = new Map<number, Promise<T>>()
    return (type: TsType): Promise<T> => {
      const known = done.get(type.id) ?? work(type)
      done.set(type.id, known)
      return known
    }
  }
  /** The driver gives PostgreSQL a type for a boolean, a number or a bigint, and lets it infer the rest from the query. */
  const sentAs = once(async (type): Promise<SentAs> => {
    const value = await checker.getNonNullableType(type)
    if (value.flags & (TypeFlags.Any! | TypeFlags.Unknown! | TypeFlags.Never!)) return 'unknown'
    if (await checker.isTypeAssignableTo(value, base.boolean)) return 'boolean'
    if (await checker.isTypeAssignableTo(value, base.number)) return 'integer'
    if (await checker.isTypeAssignableTo(value, base.bigint)) return 'bigint'
    if (await checker.isTypeAssignableTo(value, base.string)) return 'inferred'
    return (await checker.isTypeAssignableTo(base.number, value)) || (await checker.isTypeAssignableTo(base.boolean, value)) ? 'unknown' : 'inferred'
  })
  /** A piece of SQL from the driver (`pool`where …``, `pool(rows)`): the text is only complete at run time. */
  const isFragment = once(async (type) => {
    const names = new Set((await checker.getPropertiesOfType(await checker.getNonNullableType(type))).map((property) => property.name))
    return names.has('then') || (names.has('columns') && names.has('value'))
  })
  const field = once(async (type): Promise<Pick<RowField, 'type' | 'accepts'>> => {
    const value = await checker.getNonNullableType(type)
    const text = checker.typeToString(type)
    if (value.flags & (TypeFlags.Any! | TypeFlags.Unknown!)) return { type: await text, accepts: ['boolean', 'number', 'string', 'date', 'array'] }
    const kinds = ['boolean', 'number', 'string', 'date'] as const
    const accepts: ValueKind[] = []
    const fit = await Promise.all(kinds.map((kind) => fits(value, kind)))
    kinds.forEach((kind, position) => fit[position] && accepts.push(kind))
    // Anything that is not one of the simple values may hold a list.
    const simple = await Promise.all([...kinds, 'bigint' as const].map((kind) => checker.isTypeAssignableTo(value, base[kind])))
    if (!simple.some(Boolean)) accepts.push('array')
    return { type: await text, accepts }
  })
  const row = once(async (type): Promise<RowField[]> => {
    const properties = await checker.getPropertiesOfType(type)
    const kinds = properties.length ? await checker.getTypeOfSymbol(properties) : []
    return Promise.all(properties.map(async (property, position) => ({ name: property.name, optional: (property.flags & SymbolFlags.Optional!) !== 0, ...(await field(kinds[position]!)) })))
  })
  const rowOf = async (node: AstNode): Promise<{ row?: RowField[] }> => {
    const promised = node.typeArguments?.[0]
    const fields = promised ? await row(await checker.getTypeFromTypeNode(promised)) : []
    return fields.length ? { row: fields } : {}
  }

  const queries: CodeQuery[] = []
  const dynamic: SystemCode['dynamic'] = []
  const glued: AstNode[] = []
  const asks = new Set<AstNode>()
  const statements: { node: AstNode; text: string; values: readonly AstNode[] }[] = []
  const ours = new Map(templates.map((template) => [template.node, template]))
  const valueNodes = templates.flatMap((template) => template.values)
  const valueTypes = valueNodes.length ? await checker.getTypeAtLocation(valueNodes) : []
  const typeOf = new Map(valueNodes.map((node, position) => [node, valueTypes[position]!]))
  for (const { node, file, source, unit, within } of texts) {
    const template = ours.get(node)
    const target = calleeOf(template ? node.tag! : node.expression!)
    if (!target || !('framework' in target) || target.framework !== (template ? 'sql' : 'query')) continue
    const line = lineOf(source, (template ? node.tag! : node.expression!).end)
    const literal = template ? undefined : unwrap(node.arguments?.[0])
    const text = template ? template.text : literal && (literal.kind === K.StringLiteral || literal.kind === K.NoSubstitutionTemplateLiteral) ? literal.text! : undefined
    const values: SentAs[] = template ? await Promise.all(template.values.map((value) => sentAs(typeOf.get(value)!))) : []
    const pieces = template ? await Promise.all(template.values.map((value, index) => values[index] === 'inferred' && isFragment(typeOf.get(value)!))) : []
    asks.add(node)
    unit.asked.push({ node, text: text ?? literal?.getText?.().replace(/^[`'"]/, '') ?? '', whole: text !== undefined })
    if (text !== undefined) statements.push({ node, text, values: template ? template.values : (unwrap(node.arguments?.[1])?.elements ?? []) })
    if (text === undefined || pieces.includes(true)) {
      if (literal) glued.push(literal)
      dynamic.push({ file, line })
      continue
    }
    let position = indexes.get(node)
    if (position === undefined) {
      position = queries.length
      indexes.set(node, position)
      queries.push({
        file,
        line,
        text,
        // The values of `query(text, values)` are a list, and its types are not told apart.
        values: template ? values : Array<SentAs>(Math.max(0, ...[...text.matchAll(/\$(\d+)/g)].map((match) => Number(match[1])))).fill('unknown'),
        ...(await rowOf(node)),
      })
    }
    unit.queries.push({ index: position, within })
    if (/\bset_config\s*\(\s*'app\.tenant_id'/i.test(text)) unit.bindsTenant = true
  }

  // ── From each entry to what it reaches ───────────────────────────────
  const opening = new Map<string, boolean>()
  const ids = new Map([...units.values()].map((unit, position) => [unit, position]))
  /** True when `unit` runs the function it receives at `position` inside a tenant, or inside a transaction. */
  const opensParameter = (unit: Unit, position: number, what: 'tenant' | 'transaction' = 'tenant'): boolean => {
    const key = `${ids.get(unit)}:${position}:${what}`
    const done = opening.get(key)
    if (done !== undefined) return done
    opening.set(key, false)
    const inside = ({ within }: Reference) => (what === 'tenant' ? within.some(opens) : inTransaction(within, false))
    const opened = unit.references.some((reference) => reference.node.kind === K.Identifier && unit.parameters.get(reference.node.text!) === position && inside(reference))
    opening.set(key, opened)
    return opened
  }
  function opens(argument: Argument): boolean {
    const target = calleeOf(argument.callee)
    if (!target) return false
    if ('unit' in target) return opensParameter(target.unit, argument.position)
    if ((OPENS_TENANT as readonly string[]).includes(target.framework)) return argument.position === 1
    // A job runs in the context of whoever queued it, unless `dispatch` is given another one.
    if (target.framework !== 'dispatch' || argument.position !== 0 || !argument.all[2]) return false
    const options = objectOf(argument.all[2])
    return !options || (options.properties ?? []).some((property) => property.kind === K.SpreadAssignment || property.name?.text === 'envelope')
  }
  /** Whether what is within these calls is in the transaction that was open, or in one opened on the way. Another tenant has its own. */
  function inTransaction(within: readonly Argument[], open: boolean): boolean {
    return within.reduce((inside, argument) => {
      const target = calleeOf(argument.callee)
      if (!target) return inside
      if ('unit' in target) return opensParameter(target.unit, argument.position, 'transaction') || (inside && !opensParameter(target.unit, argument.position))
      if (target.framework === 'transaction') return argument.position === 0 || inside
      return inside && !((OPENS_TENANT as readonly string[]).includes(target.framework) && argument.position === 1)
    }, open)
  }
  /** `audit('…', { outcome: 'failure' })` is always recorded apart: it is about what was not saved. */
  const recordsFailure = (call: AstNode): boolean => {
    const outcome = objectOf(call.arguments?.[1])?.properties?.find((property) => property.name?.text === 'outcome')?.initializer
    return !!outcome && outcome.kind === K.StringLiteral && outcome.text !== 'success'
  }
  const handlers = new Map<Unit, Unit[]>()
  for (const { event, unit } of listeners) {
    const target = calleeOf(event)
    if (target && 'unit' in target) handlers.set(target.unit, [...(handlers.get(target.unit) ?? []), unit])
  }
  const startedBy = { dispatch: 'job', startWorkflow: 'workflow', emitEvent: 'event' } as const
  const contracts = new Map<string, string>()
  for (const module of project.modules) {
    for (const item of [...module.jobs, ...module.workflows]) contracts.set(item.file, item.name)
    for (const item of module.events) contracts.set(item.file, item.definition.name)
  }
  const unread = project.modules.flatMap((module) => module.listeners).filter((file) => !files.has(file))
  const nameOf = (unit: Unit) => (unit.name === 'default' ? (contracts.get(unit.file) ?? unit.file) : unit.name)
  /** What routes and pages that only read run. */
  const readers = new Set<Unit>()
  /** Routes whose code looks at who is calling, besides what the contract asks. */
  const asksWho = new Set<string>()
  /** Routes that call `audit()` outside a transaction, and the ones that write there. */
  const recordsAlone = new Set<string>()
  const writesAlone = new Set<string>()
  /** Routes that write with a text that is only complete at run time. */
  const writesAtRunTime = new Set<string>()

  const entry = (kind: CodeEntry['kind'], module: string, file: string, name: string, tenant: boolean, starts: CodeEntry['starts'] = [], atomic = false): CodeEntry | null => {
    const contract = files.get(file)?.statements?.find((statement) => statement.kind === K.ExportAssignment)
    const start = contract && units.get(contract)
    if (!start) {
      unread.push(file)
      return null
    }
    const result: CodeEntry = { kind, name, module, file, tenant, queries: [], starts }
    const seen = new Set<string>()
    // `together`: whether what `unit` saves is in the transaction of the change. Work that is started has its own, later.
    const walk = (unit: Unit, inTenant: boolean, together: boolean | undefined, path: string[]): void => {
      const key = `${ids.get(unit)}:${inTenant}:${together}`
      if (seen.has(key)) return
      seen.add(key)
      if (kind === 'page' || name.startsWith('GET ')) readers.add(unit)
      for (const { node } of unit.references) {
        const name = node.text ?? node.name?.text ?? ''
        if (WHO.has(name)) asksWho.add(file)
      }
      if (unit.asked.some(({ whole, text }) => !whole && WRITES.test(text))) writesAtRunTime.add(file)
      const inside = inTenant || unit.bindsTenant
      for (const { index: query, within } of unit.queries) {
        result.queries.push({ query, inTenant: inside || within.some(opens), path })
        if (together !== undefined && WRITES.test(queries[query]!.text) && !inTransaction(within, together)) writesAlone.add(file)
      }
      for (const { node, within } of unit.references) {
        const target = targets.get(node)
        const call = node.parent
        if (target && 'framework' in target && target.framework === 'audit' && call?.expression === node && together !== undefined && !recordsFailure(call) && !inTransaction(within, together)) recordsAlone.add(file)
        if (!target || !('unit' in target) || target.unit === unit) continue
        const opened = inside || within.some(opens)
        const direct = within.at(-1)
        const verb = direct?.position === 0 ? calls(direct) : undefined
        const isStarted = !!verb && verb in startedBy
        if (isStarted) {
          const what = startedBy[verb as keyof typeof startedBy]
          const started = contracts.get(target.unit.file) ?? target.unit.name
          if (!result.starts.some((item) => item.kind === what && item.name === started)) result.starts.push({ kind: what, name: started })
          if (what === 'event') for (const handler of handlers.get(target.unit) ?? []) walk(handler, opened, undefined, [...path, started])
        }
        walk(target.unit, opened, together === undefined || isStarted ? undefined : inTransaction(within, together), [...path, nameOf(target.unit)])
      }
    }
    walk(start, tenant, atomic, [])
    return result
  }
  const entries = project.modules.flatMap((module) => [
    ...module.routes.map(({ file, contract }) => entry(isPage(contract) ? 'page' : 'route', module.id, file, `${isPage(contract) ? 'GET' : contract.method} ${contract.path}`, contract.tenant === 'required', [], !isPage(contract) && contract.atomic === true)),
    ...module.schedules.map((schedule) => entry('schedule', module.id, schedule.file, schedule.name, schedule.definition.tenants !== 'none', [{ kind: 'job', name: schedule.job }])),
    ...module.jobs.map((job) => entry('job', module.id, job.file, job.name, true)),
    ...module.workflows.map((workflow) => entry('workflow', module.id, workflow.file, workflow.name, true)),
  ]).filter((item): item is CodeEntry => !!item)

  // ── Names the code gives to values, which may be how an entity gets a field ──
  const given = new Map(project.modules.filter((module) => module.entities.length > 0).map((module) => {
    const found = new Set<string>()
    const collect = (node: AstNode): void => {
      const callee = node.kind === K.CallExpression ? node.expression! : undefined
      if (CONTRACT.has(callee?.name?.text ?? '')) return
      // `defineRoute({ summary, handler })`: the options are no values of the module, and what is inside them may be.
      const options = /^define[A-Z]/.test(callee?.text ?? '') ? objectOf(node.arguments?.[0]) : undefined
      if (options) return options.properties?.forEach((property) => property.forEachChild(collect))
      if (node.kind === K.PropertyAssignment || node.kind === K.ShorthandPropertyAssignment) found.add(node.name!.text ?? '')
      node.forEachChild(collect)
    }
    for (const { file, source } of sources) {
      if (!file.startsWith(`modules/${module.id}/`)) continue
      for (const [, name] of source.text!.matchAll(/\bas\s+"?([a-z_]\w*)/g)) found.add(name!)
      collect(source)
    }
    return [module.id, found]
  }))

  // ── Risks the code shows by itself ───────────────────────────────────
  const called = new Map<Unit, AstNode[]>()
  const lists = new Map<Unit, AstNode[]>()
  for (const [node, target] of targets) {
    if (!('unit' in target)) continue
    const callee = node.parent && node.parent.kind === K.PropertyAccessExpression && node.parent.name === node ? node.parent : node
    const call = callee.parent
    if (!call || call.kind !== K.CallExpression) continue
    const [into, value] = call.expression === callee ? [called, call] : call.arguments?.[0] === callee && EACH.has(call.expression!.name?.text ?? '') ? [lists, call.expression!.expression!] : []
    if (into && value) into.set(target.unit, [...(into.get(target.unit) ?? []), value])
  }
  const fileOf = new Map(sources.map(({ file, source }) => [source, file]))
  const at = (node: AstNode, ...others: AstNode[]) => {
    let top = node
    while (top.parent) top = top.parent
    // `pos` is before the space and the comments.
    const lineAt = (start: AstNode) => lineOf(top, start.pos + /^(?:\s|\/\/[^\n]*|\/\*[\s\S]*?\*\/)*/.exec(top.text!.slice(start.pos, start.end))![0].length)
    const statement = (inside: AstNode) => {
      let whole = inside
      while (whole.parent && !whole.parent.statements && !(whole.parent.statement === whole)) whole = whole.parent
      return whole
    }
    return { file: fileOf.get(top)!, line: lineAt(node), [ANSWERED_AT]: [node, ...others].flatMap((one) => [lineAt(one), lineOf(top, one.end), lineAt(statement(one))]) }
  }
  const app = existsSync(join(project.root, 'app.ts')) ? withoutComments(readFileSync(join(project.root, 'app.ts'), 'utf8')) : ''
  const atomicAudit = /\batomicAudit\s*:\s*true\b/.test(app)
  const changes = project.modules.flatMap((module) => module.routes.flatMap(({ file, contract }) => {
    if (isPage(contract) || contract.method === 'GET') return []
    const name = `${contract.method} ${contract.path}`
    const asked = entries.find((item) => item.file === file)?.queries ?? []
    return [{
      file, name, method: contract.method,
      permission: typeof contract.access === 'string' ? null : contract.access.permission,
      writes: writesAtRunTime.has(file) || asked.some(({ query }) => WRITES.test(queries[query]!.text)),
      asksWho: asksWho.has(file),
      // The record that the contract asks for is saved after the handler, whatever transaction it opened.
      recordsApart: atomicAudit && contract.atomic !== true && (!!contract.audit || recordsAlone.has(file)),
      // What another tenant gets is saved by itself, and stays when the rest is undone.
      leaves: contract.atomic === true && (writesAlone.has(file) || recordsAlone.has(file)),
    }]
  }))
  const risks = await readRisks({
    view, sources, statements, queries, glued, asks, calls: called, lists, readers, changes, real, at,
    opensTenant: (call) => {
      const verb = targets.get(call.expression!.name ?? call.expression!)
      return !!verb && 'framework' in verb && (OPENS_TENANT as readonly string[]).includes(verb.framework)
    },
    functionAt: unitAt,
    ownerOf: (node) => {
      let up: AstNode | undefined = node
      while (up && !units.has(up)) up = up.parent
      return up && units.get(up)
    },
    targetOf: (name) => {
      const target = targets.get(name)
      return target && 'unit' in target ? target.unit : undefined
    },
  })
  return { code: { queries, dynamic, entries, given, unread }, risks }
}
