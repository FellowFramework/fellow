import { expect, test } from 'bun:test'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { refusedComponents } from '../src/agent/components'

test('a component that the build would refuse is said, with its line, and only that one', async () => {
  const root = join(import.meta.dir, `.tmp-components-${process.pid}`)
  const write = (file: string, text: string) => {
    mkdirSync(join(root, file, '..'), { recursive: true })
    writeFileSync(join(root, file), text)
  }
  const page = (script: string, template: string) => `<script setup lang="ts">\n${script}\n</script>\n<template>\n  ${template}\n</template>\n`
  try {
    mkdirSync(root)
    expect(await refusedComponents(root)).toEqual([])
    write('modules/notes/lib/types.ts', 'export interface Note { title: string }\n')
    write('modules/notes/pages/Right.vue', page("import type { Note } from '../lib/types'\ndefineProps<Note>()", '<p>{{ title }}</p>'))
    write('modules/notes/pages/Open.vue', page('', '<div><b></div>'))
    write('src/components/Twice.vue', page('defineProps<{ a: string }>()\ndefineProps<{ b: string }>()', '<p />'))
    write('modules/notes/node_modules/other/Broken.vue', '<template><b></template>')
    // What cannot be read is the type of the other file, so that is the place that is said.
    write('modules/notes/lib/computed.ts', 'type One<T> = T extends string ? { a: string } : { b: string }\nexport type Computed = One<string>\n')
    write('src/components/Typed.vue', page("import type { Computed } from '../../modules/notes/lib/computed'\ndefineProps<Computed>()", '<p />'))
    expect(await refusedComponents(root)).toEqual([
      expect.objectContaining({ id: 'FW-PAGE-005', severity: 'warning', file: 'modules/notes/pages/Open.vue', line: 5, message: 'The build refuses this component: Element is missing end tag.' }),
      expect.objectContaining({ file: 'src/components/Twice.vue', line: 3, message: 'The build refuses this component: duplicate defineProps() call' }),
      expect.objectContaining({ file: 'src/components/Typed.vue', message: expect.stringMatching(/^The build refuses this component: Unresolvable type: TSConditionalType \(modules\/notes\/lib\/computed\.ts:1\)$/) }),
    ])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
