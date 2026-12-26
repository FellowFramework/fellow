import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Diagnostic } from '@fellowframework/core'
import { isPage, type Project } from '@fellowframework/core/project'
import type { AstNode, ProjectView, TsType, TypeService } from './types'

/**
 * Each page beside the component it shows: what the component asks for and the page does not give. Nothing else sees it:
 * the component is found by its name, at run time, and each of the two is right by itself.
 */

/** What every page gives beside its own props (`sharedProps` in core/src/page.ts). */
const SHARED = ['auth', 'csrfToken', 'errors', 'navigation']
/** A component with more differences than this says enough with the first ones. */
const SHOWN = 4
/** How deep a value is followed: a type may contain itself. */
const DEPTH = 8

interface Shown {
  id: string
  page: string
  component: string
}

interface Gap {
  path: string
  asked: string
  /** Undefined when the page has no such prop. */
  given?: string
  /** The type of the page has other names than the ones it says (`z.looseObject()`, `z.record()`): this may be one of them. */
  unsaid?: true
}

/**
 * What a page gives, for the comparison. An application without `datesAsText` has the type of the server in its props: whoever
 * asks for the text that arrives is right, and whoever asks for a `Date` was not told yet, so a date fits both. A list
 * that may not be changed is a list like the others.
 */
const GIVEN = `type Sent<T> = unknown extends T ? T
  : T extends string | number | boolean | bigint | symbol | null | undefined | ((...args: never) => unknown) ? T
  : T extends { toJSON(): unknown } ? any
  : { -readonly [K in keyof T]: Sent<T[K]> }
type Given<M> = M extends { default: { readonly __types?: infer T } } ? NonNullable<T> extends { props: infer P } ? Sent<P> : never : never`

export async function propsFindings(types: TypeService, project: Project): Promise<Diagnostic[]> {
  const files = new Map(project.modules.flatMap((module) => Object.entries(module.componentFiles)))
  const pages = project.modules.flatMap((module) =>
    module.routes.flatMap(({ file, contract }): Shown[] => {
      const component = isPage(contract) ? files.get(contract.component) : undefined
      return component ? [{ id: contract.id, page: file, component }] : []
    }),
  )
  if (pages.length === 0) return []
  const from = (file: string) => `typeof import(${JSON.stringify(join(project.root, file.replace(/\.tsx?$/, '')))})`
  const text = [
    GIVEN,
    'type Asked<M> = M extends { default: infer C } ? C extends abstract new (...args: any) => { $props: infer P } ? P : C extends (props: infer P, ...rest: any) => unknown ? P : never : never',
    ...pages.map(({ page, component }, index) => `export type Given${index} = Given<${from(page)}>\nexport type Asked${index} = Asked<${from(component)}>`),
  ].join('\n')
  const probe = `${pages[0]!.page.replace(/[^/]+$/, '')}__fellow_props.ts`
  return types.read((view) => compare(view, pages, probe), [{ file: probe, text }])
}

async function compare(view: ProjectView, pages: Shown[], probe: string): Promise<Diagnostic[]> {
  const { checker, root } = view
  const module = await checker.getSymbolOfSourceFile(join(root, probe))
  if (!module) return []
  const symbols = new Map((await checker.getExportsOfModule(module)).map((symbol) => [symbol.name, symbol]))
  const found: Diagnostic[] = []
  let shared: Set<string> | null | undefined
  for (const [index, shown] of pages.entries()) {
    const [given, asked] = [symbols.get(`Given${index}`), symbols.get(`Asked${index}`)]
    if (!given || !asked) continue
    const [gives, asks] = [await checker.getDeclaredTypeOfSymbol(given), await checker.getDeclaredTypeOfSymbol(asked)]
    const later = await askedTooSoon(view, shown.page, asks)
    if (later.length > 0) {
      found.push({
        id: 'FW-PAGE-004',
        severity: 'warning',
        rule: 'page-gives-what-its-component-asks',
        message: `The component asks for ${later.map((name) => `\`${name}\``).join(', ')} as always there, and the page gives ${later.length > 1 ? 'them' : 'it'} with \`defer()\`, after the first answer. Page: ${shown.page}.`,
        file: shown.component,
        line: lineOfProps(join(root, shown.component)),
        suggestion: `Ask for ${later.length > 1 ? 'them' : 'it'} as optional (\`${later[0]}?\`) and show something until ${later.length > 1 ? 'they arrive' : 'it arrives'}.`,
      })
    }
    if (await checker.isTypeAssignableTo(gives, asks)) continue
    shared ??= await sharedNames(view)
    const gaps = await gapsOf(view, gives, asks, '', 0)
    const real = gaps.filter((gap) => !gap.unsaid && (gap.given !== undefined || gap.path.includes('.') || (shared !== null && !shared!.has(gap.path))))
    if (real.length === 0 || (await onlyRedirects(view, shown.page))) continue
    const dates = real.some((gap) => gap.given !== undefined && /\bDate\b/.test(gap.asked) && !/\bDate\b/.test(gap.given))
    const said = real.slice(0, SHOWN).map((gap) => (gap.given === undefined ? `\`${gap.path}\` (\`${gap.asked}\`), which the page does not give` : `\`${gap.path}\` as \`${gap.asked}\`, and the page gives \`${gap.given}\``))
    found.push({
      id: 'FW-PAGE-004',
      severity: 'warning',
      rule: 'page-gives-what-its-component-asks',
      message: `The component asks for ${said.join('; ')}${real.length > SHOWN ? `; and ${real.length - SHOWN} more` : ''}. Page: ${shown.page}.`,
      file: shown.component,
      line: lineOfProps(join(root, shown.component)),
      suggestion: dates
        ? 'A date reaches the browser as text. Ask for it as `string`, or for `AsJson<T>` of the type of the server, and make a `Date` of it where it is shown.'
        : 'Declare it in `props` of the page and return it from the handler, or change what the component asks for.',
    })
  }
  return found
}

async function gapsOf(view: ProjectView, given: TsType, asked: TsType, path: string, depth: number): Promise<Gap[]> {
  const { checker, SymbolFlags } = view
  const has = new Map((await checker.getPropertiesOfType(given)).map((symbol) => [symbol.name, symbol]))
  const gaps: Gap[] = []
  for (const wanted of await checker.getPropertiesOfType(asked)) {
    const at = path ? `${path}.${wanted.name}` : wanted.name
    const own = has.get(wanted.name)
    const asks = await checker.getTypeOfSymbol(wanted)
    if (!own) {
      if (wanted.flags & SymbolFlags.Optional!) continue
      const unsaid = (await checker.getIndexInfosOfType(given)).length > 0
      gaps.push({ path: at, asked: await checker.typeToString(asks), ...(unsaid && { unsaid }) })
      continue
    }
    const gives = await checker.getTypeOfSymbol(own)
    if (await checker.isTypeAssignableTo(gives, asks)) continue
    const inside = depth < DEPTH ? await inner(view, gives, asks, at, depth) : []
    gaps.push(...(inside.length ? inside : [{ path: at, asked: await checker.typeToString(asks), given: await checker.typeToString(gives) }]))
  }
  return gaps
}

/** The differences inside two values that do not fit. None when the difference is the values themselves. */
async function inner(view: ProjectView, given: TsType, asked: TsType, path: string, depth: number): Promise<Gap[]> {
  const { checker, TypeFlags } = view
  let [gives, asks] = [await checker.getNonNullableType(given), await checker.getNonNullableType(asked)]
  // What does not fit is that it may be missing.
  if (await checker.isTypeAssignableTo(gives, asks)) return []
  let at = path
  if ((await checker.isArrayLikeType(gives)) && (await checker.isArrayLikeType(asks))) {
    const [one, other] = [await checker.getTypeArguments(gives), await checker.getTypeArguments(asks)]
    if (one.length !== 1 || other.length !== 1) return []
    gives = await checker.getNonNullableType(one[0]!)
    asks = await checker.getNonNullableType(other[0]!)
    at = `${path}[]`
  }
  if (!(gives.flags & TypeFlags.Object! && asks.flags & (TypeFlags.Object! | TypeFlags.Intersection!))) return []
  return gapsOf(view, gives, asks, at, depth + 1)
}

/** Props that `defer()` gives after the first answer, and that the component asks for as always there. */
async function askedTooSoon(view: ProjectView, page: string, asks: TsType): Promise<string[]> {
  const { checker, SymbolFlags } = view
  if (!/\bdefer\(/.test(readFileSync(join(view.root, page), 'utf8'))) return []
  const handler = await propertyNamed(view, page, 'handler')
  const returned = handler && (await returnedBy(view, handler))
  if (!returned) return []
  const late = new Set<string>()
  for (const symbol of await checker.getPropertiesOfType(await checker.getNonNullableType(returned))) {
    if (/\bDeferred</.test(await checker.typeToString(await checker.getTypeOfSymbol(symbol)))) late.add(symbol.name)
  }
  const wanted = (await checker.getPropertiesOfType(asks)).filter((symbol) => late.has(symbol.name) && !(symbol.flags & SymbolFlags.Optional!))
  const always = await Promise.all(wanted.map(async (symbol) => !/\b(?:undefined|unknown|any)\b/.test(await checker.typeToString(await checker.getTypeOfSymbol(symbol)))))
  return wanted.filter((_, index) => always[index]).map((symbol) => symbol.name)
}

/** The names `share` of app.ts gives to every page, with the framework's own. Null when they cannot be known. */
async function sharedNames(view: ProjectView): Promise<Set<string> | null> {
  const share = await propertyNamed(view, 'app.ts', 'share')
  if (!share) return new Set(SHARED)
  const returned = await returnedBy(view, share)
  const names = returned ? (await view.checker.getPropertiesOfType(returned)).map((symbol) => symbol.name) : []
  return names.length > 0 ? new Set([...SHARED, ...names]) : null
}

/** A page whose handler never gives props shows no component: it only sends the visitor to another address. */
async function onlyRedirects(view: ProjectView, page: string): Promise<boolean> {
  const handler = await propertyNamed(view, page, 'handler')
  const returned = handler && (await returnedBy(view, handler))
  return !!returned && !!(returned.flags & (view.TypeFlags.Null! | view.TypeFlags.Never!))
}

async function propertyNamed(view: ProjectView, file: string, name: string): Promise<AstNode | undefined> {
  const source = await view.program.getSourceFile(join(view.root, file))
  let found: AstNode | undefined
  const visit = (node: AstNode): void => {
    if (found) return
    if ((node.kind === view.SyntaxKind.PropertyAssignment || node.kind === view.SyntaxKind.MethodDeclaration || node.kind === view.SyntaxKind.ShorthandPropertyAssignment) && node.name?.text === name) found = node
    else node.forEachChild(visit)
  }
  if (source) visit(source)
  return found
}

async function returnedBy(view: ProjectView, property: AstNode): Promise<TsType | undefined> {
  const { checker } = view
  const [type] = await checker.getTypeAtLocation([property.initializer ?? property.name ?? property])
  const [signature] = type ? await checker.getSignaturesOfType(type, 0) : []
  const returned = signature && (await checker.getReturnTypeOfSignature(signature))
  return returned && ((await checker.getAwaitedType(returned)) ?? returned)
}

function lineOfProps(file: string): number {
  const lines = readFileSync(file, 'utf8').split('\n')
  const at = lines.findIndex((line) => /\bdefineProps\b|\bexport\s+default\b/.test(line))
  return at < 0 ? 1 : at + 1
}
