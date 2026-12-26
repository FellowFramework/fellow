import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import type { Diagnostic } from '@fellowframework/core'
import { loadProject } from '@fellowframework/core/project'
import { systemCode } from '../src/agent/system'
import { hasContentMappers, openTypes, uncheckedVueFiles, type TypeCheckResult } from '../src/agent/types'

const EXAMPLE = join(import.meta.dir, '../../../examples/records')
const EXAMPLE_TSCONFIG = JSON.parse(readFileSync(join(EXAMPLE, 'tsconfig.json'), 'utf8'))
const REACT = join(import.meta.dir, '../../react')

interface Case {
  /** The page's `props` schema, inside `z.object({ … })`. */
  gives: string
  /** What the component asks for: the type of `defineProps`. */
  asks: string
  template?: string
  script?: string
  handler?: string
  react?: boolean
}

/** What a page and its component disagree on, and what has to be said of it. */
const WRONG: Record<string, Case & { said: string }> = {
  Missing: { gives: 'title: z.string()', asks: '{ title: string; owner: string }', said: '`owner` (`string`), which the page does not give' },
  OtherType: { gives: 'total: z.string()', asks: '{ total: number }', said: '`total` as `number`, and the page gives `string`' },
  MayBeNull: { gives: 'total: z.number().nullable()', asks: '{ total: number }', said: '`total` as `number`, and the page gives `number | null`' },
  Inside: { gives: 'items: z.array(z.object({ id: z.string(), author: z.object({ name: z.string() }).nullable() }))', asks: '{ items: { id: string; author: { name: string; email: string } | null }[] }', said: '`items[].author.email` (`string`), which the page does not give' },
  OfAnEntity: { gives: 'item: itemSchema', asks: '{ item: Item }', script: "import type { Item } from '../entities/item'", said: '`item.created_at` as `Date`, and the page gives `string`' },
  Many: { gives: 'title: z.string()', asks: '{ a: string; b: string; c: string; d: string; e: string; f: string }', said: '`d` (`string`), which the page does not give; and 2 more' },
  InReact: { gives: 'total: z.string()', asks: '{ total: number }', react: true, said: '`total` as `number`, and the page gives `string`' },
  TooSoon: { gives: 'title: z.string(), stats: z.number()', asks: '{ title: string; stats: number }', handler: "async () => ({ title: 'x', stats: defer(() => 1) })", said: '`stats` as always there, and the page gives it with `defer()`' },
}

const RIGHT: Record<string, Case> = {
  Same: { gives: 'title: z.string(), total: z.number(), items: z.array(z.object({ id: z.string() }))', asks: '{ title: string; total: number; items: { id: string }[] }' },
  LessThanGiven: { gives: 'title: z.string(), total: z.number()', asks: '{ title: string }' },
  Optional: { gives: 'title: z.string()', asks: '{ title?: string; owner?: string }' },
  DateAsText: { gives: 'at: z.date(), item: itemSchema', asks: '{ at: string; item: AsJson<Item> }', script: "import type { AsJson } from '@fellowframework/core/contracts'\nimport type { Item } from '../entities/item'" },
  EveryPageHasIt: { gives: 'title: z.string()', asks: '{ title: string; auth: unknown; navigation: unknown[] }' },
  SharedByTheApp: { gives: 'title: z.string()', asks: '{ title: string; banner: string | null }' },
  OnlyRedirects: { gives: '', asks: '{ owner: string }', handler: "async () => redirect('/elsewhere')" },
  AsksForNothing: { gives: 'title: z.string()', asks: '' },
  InReactToo: { gives: 'total: z.number()', asks: '{ total: number }', react: true },
  Later: { gives: 'title: z.string(), stats: z.number()', asks: '{ title: string; stats?: number }', handler: "async () => ({ title: 'x', stats: defer(() => 1) })" },
  LaterOrNothing: { gives: 'stats: z.number()', asks: '{ stats: number | undefined }', handler: 'async () => (Math.random() > 2 ? redirect(\'/elsewhere\') : { stats: defer(() => 1) })', react: true },
  MayNotBeChanged: { gives: 'items: z.array(z.string()).readonly(), rows: z.array(z.object({ tags: z.array(z.string()).readonly() })).readonly()', asks: '{ items: string[]; rows: { tags: string[] }[] }' },
  OtherNames: { gives: 'item: z.looseObject({ id: z.string() }), totals: z.record(z.string(), z.number())', asks: '{ item: { id: string; color: string }; totals: { open: number } }' },
}

/** An application of before `AppTypes`: a date fits who asks for the text that arrives, and who asks for what the server has. */
const BEFORE: Record<string, Case> = {
  Text: { gives: 'at: z.date(), item: itemSchema', asks: '{ at: string; item: { created_at: string } }' },
  Server: { gives: 'at: z.date().nullable(), item: itemSchema', asks: '{ at: Date | null; item: Item }', script: "import type { Item } from '../entities/item'" },
  Wrong: { gives: 'at: z.date(), total: z.string()', asks: '{ at: string; total: number }' },
}

const CHOSEN = `declare module '@fellowframework/core' {
  interface AppTypes {
    datesAsText: true
    strictForms: true
  }
}
`
const filesOf = (cases: [string, Case][], chosen: string): Record<string, string> => ({
  'package.json': '{ "name": "props", "type": "module" }\n',
  'tsconfig.json': JSON.stringify({
    ...EXAMPLE_TSCONFIG,
    compilerOptions: { ...EXAMPLE_TSCONFIG.compilerOptions, jsx: 'react-jsx', paths: { '~/*': ['./*'], '@fellowframework/react': [`${REACT}/src/index.ts`], 'react/*': [`${REACT}/node_modules/@types/react/*`] } },
  }),
  'app.ts': `import { defineApp } from '@fellowframework/core'
${chosen}export default defineApp({ share: async ({ identity }) => (identity ? { banner: 'Training' } : { banner: null }) })
`,
  'modules/fwprops/module.ts': "import { defineModule } from '@fellowframework/core'\nexport default defineModule({ id: 'fwprops', version: '0.1.0', name: 'Props', description: 'Pages and components', fellow: '^1.0.0-beta.0', permissions: {} })\n",
  'modules/fwprops/entities/item.ts': "import { z } from '@fellowframework/core/contracts'\nexport const itemSchema = z.object({ id: z.string(), created_at: z.date() })\nexport type Item = z.output<typeof itemSchema>\n",
  ...Object.fromEntries(
    cases.flatMap(([name, { gives, asks, template = '<p>ok</p>', script = '', handler = 'async () => null', react }]) => [
      [
        `modules/fwprops/routes/${name.toLowerCase()}.page.ts`,
        `import { defer, definePage, redirect, z } from '@fellowframework/core'
import { itemSchema } from '../entities/item'
void [defer, redirect, itemSchema]
export default definePage({
  id: 'fwprops.${name.toLowerCase()}', path: '/fwprops/${name.toLowerCase()}', component: 'fwprops/${name}', summary: '${name}', access: 'public', tenant: 'none',
  props: z.object({ ${gives} }),
  handler: ${handler === 'async () => null' ? 'async (): Promise<any> => ({})' : handler},
})
`,
      ],
      react
        ? [`modules/fwprops/pages/${name}.tsx`, `export default function ${name}(props: ${asks}) {\n  void props\n  return null\n}\n`]
        : [`modules/fwprops/pages/${name}.vue`, `<script setup lang="ts">\n${script}\n${asks ? `defineProps<${asks}>()` : ''}\n</script>\n\n<template>\n  ${template}\n</template>\n`],
    ]),
  ),
})

/** What an application may have written in a form before there was a choice. */
const FORMS = {
  'modules/fwprops/pages/Everything.tsx': `import { createClient, useForm, type Form } from '@fellowframework/react'
type Body = { title: string; amount: number | null; kind: 'a' | 'b'; due?: string }
const api = createClient<{ 'x.save': { params: undefined; query: undefined; body: Body; output: { at: Date } } }>({})
const total = (value: number) => value
function Fields({ form }: { form: Form<Body & Record<string, unknown>, unknown> }) {
  return <input name="title" value={form.data.title} onChange={(event) => form.setData(event.target.name, event.target.value)} />
}
export default function Everything() {
  const form = useForm(api, 'x.save', { title: '', amount: null, kind: 'a' })
  form.setData('confirm', total(form.data.amount ?? 0))
  return <Fields form={form} />
}
`,
  'modules/fwprops/pages/All.vue': `<script setup lang="ts">
import { createClient, useForm, type Form } from '@fellowframework/vue'
type Body = { title: string; amount: number | null; kind: 'a' | 'b'; due?: string }
const api = createClient<{ 'x.save': { params: undefined; query: undefined; body: Body; output: { at: Date } } }>({})
const total = (value: number) => value
const form = useForm(api, 'x.save', { title: '', amount: null, kind: 'a' })
const same: Form<Body & Record<string, unknown>, unknown> = form
form.data.confirm = total(form.data.amount ?? 0)
</script>

<template>
  <input v-model="form.data.title" @change="same.data.changed = true" />
</template>
`,
}

const write = (files: Record<string, string>) => {
  const root = mkdtempSync(join(import.meta.dir, '.tmp-app-props-'))
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, file)), { recursive: true })
    writeFileSync(join(root, file), text)
  }
  symlinkSync(join(EXAMPLE, 'node_modules'), join(root, 'node_modules'))
  return root
}
const findingsOf = async (root: string): Promise<Diagnostic[]> => {
  const read = await systemCode(await loadProject(root))
  expect(read.reason).toBe('')
  return read.risks.filter((risk) => risk.id === 'FW-PAGE-004')
}
const componentsOf = (findings: Diagnostic[]) => findings.map((finding) => basename(finding.file!).replace(/\.\w+$/, '')).sort()

describe('a page and the component it shows', () => {
  let root: string
  let findings: Diagnostic[]

  beforeAll(async () => {
    root = write(filesOf(Object.entries<Case>({ ...WRONG, ...RIGHT }), CHOSEN))
    findings = await findingsOf(root)
  }, 30_000)
  afterAll(() => rmSync(root, { recursive: true, force: true }))

  test('what the component asks for and the page does not give is said, with the way to it', () => {
    expect(componentsOf(findings)).toEqual(Object.keys(WRONG).sort())
    for (const [name, { said }] of Object.entries(WRONG)) {
      const finding = findings.find((entry) => entry.file!.includes(`/${name}.`))!
      expect(finding.message).toContain(said)
      expect(finding.message).toContain(`modules/fwprops/routes/${name.toLowerCase()}.page.ts`)
      expect(finding).toMatchObject({ severity: 'warning', line: WRONG[name]!.react ? 1 : 3 })
    }
    expect(findings.find((entry) => entry.file!.includes('OfAnEntity'))!.suggestion).toContain('AsJson<T>')
    expect(findings.find((entry) => entry.file!.includes('TooSoon'))!.suggestion).toContain('`stats?`')
  })
})

test('an application that chose nothing keeps its types, and nobody is told that the right one is wrong', async () => {
  const errorsWith = async (chosen: string) => {
    const root = write({ ...filesOf(Object.entries(BEFORE), chosen), ...FORMS })
    try {
      const types = await openTypes(root)
      try {
        const { diagnostics } = await types.check()
        return { components: componentsOf(await findingsOf(root)), errors: [...new Set(diagnostics.map((entry) => basename(entry.file!)))].sort() }
      } finally {
        await types.close()
      }
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }
  expect(await errorsWith('')).toEqual({ components: ['Wrong'], errors: [] })
  expect(await errorsWith(CHOSEN)).toEqual({ components: ['Server', 'Wrong'], errors: ['All.vue', 'Everything.tsx'] })
}, 60_000)

describe('.vue files are checked by the compiler, on Bun alone', () => {
  const page = 'modules/home/pages/Welcome.vue'
  const before = readFileSync(join(EXAMPLE, page), 'utf8')
  const said = ({ diagnostics }: TypeCheckResult) => diagnostics.map((entry) => `${entry.id} ${entry.file}`)
  const edited = (from: string, to: string) => {
    expect(before.split(from).length).toBe(2)
    return { file: page, text: before.replace(from, to) }
  }

  test('the example is clean, and a mistake in a template has its file and line', async () => {
    expect(await uncheckedVueFiles(EXAMPLE)).toBe(0)
    const types = await openTypes(EXAMPLE)
    try {
      expect(said(await types.check())).toEqual([])
      const result = await types.check({ proposed: [edited('{{ app }}', '{{ aap }}')] })
      expect(said(result)).toEqual([`TS2339 ${page}`])
      expect(result.diagnostics[0]!.line).toBe(before.slice(0, before.indexOf('{{ app }}')).split('\n').length)
      // HTML that browsers have and the types of Vue do not, and the elements of `@fellowframework/ask`.
      const html = '<search popover="manual"><button popovertarget="x" popovertargetaction="hide" /><input type="file" webkitdirectory /></search>'
      expect(said(await types.check({ proposed: [edited('{{ app }}', `{{ app }}${html}`)] }))).toEqual([])
      expect(said(await types.check({ proposed: [edited('<fellow-ask ', '<fellow-ask :source="1" ')] }))).toEqual([`TS2322 ${page}`])
      expect(said(await types.check({ proposed: [edited('<main', '<not-there /><main')] }))).toEqual([`TS2339 ${page}`])
    } finally {
      await types.close()
    }
  }, 30_000)

  test('a mapper is seen in a tsconfig.json with comments, and with or without its extensions', async () => {
    const root = mkdtempSync(join(tmpdir(), 'fellow-mapper-'))
    try {
      mkdirSync(join(root, 'src'))
      writeFileSync(join(root, 'src/App.vue'), '<template><p /></template>\n')
      const left = async (mappers: string) => {
        writeFileSync(join(root, 'tsconfig.json'), `{\n  // The compiler\n  "compilerOptions": { "strict": true },${mappers ? `\n  "contentMappers": [${mappers}],` : ''}\n}\n`)
        return [hasContentMappers(join(root, 'tsconfig.json')), await uncheckedVueFiles(root)]
      }
      expect(await left('')).toEqual([false, 1])
      expect(await left('{ "package": "@vue/content-mapper", "extensions": [".vue"] }')).toEqual([true, 0])
      expect(await left('{ "package": "@vue/content-mapper", "include": ["src"] }')).toEqual([true, 0])
      expect(await left('{ "package": "@astrojs/ts-content-mapper", "extensions": [".astro"] }')).toEqual([true, 1])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('nothing stays behind: neither a process of the mapper nor the pipes it was reached through', async () => {
    const pipes = () => readdirSync(process.env.TMPDIR ?? '/tmp').filter((name) => name.startsWith('fellow-types-'))
    const already = pipes()
    const types = await openTypes(EXAMPLE)
    await types.check()
    await types.close()
    expect(pipes().filter((name) => !already.includes(name))).toEqual([])
  }, 30_000)
})
