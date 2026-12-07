import { expect, test } from 'bun:test'
import { join } from 'node:path'

test('@fellowframework/ask/comments bundles cleanly for browsers with zero external dependencies', async () => {
  const result = await Bun.build({ entrypoints: [join(import.meta.dir, '../src/comments.ts')], target: 'browser' })
  expect(result.success).toBe(true)
  const code = await result.outputs[0]!.text()
  expect(code).toContain('fellow-comments')
  expect(code).not.toContain('innerHTML')
  expect(code).not.toContain('@modelcontextprotocol')
})
