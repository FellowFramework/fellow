import { describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { cosineSimilarity, hybridSearch, rankWithRrf } from '../src/agent/embeddings'
import { buildPack, type SearchItem, type SearchResult } from '../src/agent/search'

describe('Phase 2: contract-graph expansion and optional bun:sqlite hybrid search', () => {
  test('cosineSimilarity and rankWithRrf fuse lexical and semantic rankings cleanly', () => {
    expect(cosineSimilarity(new Float32Array([1, 0]), new Float32Array([1, 0]))).toBeCloseTo(1)
    expect(cosineSimilarity(new Float32Array([1, 0]), new Float32Array([0, 1]))).toBeCloseTo(0)
    const fused = rankWithRrf(
      [
        [{ id: 'a' }, { id: 'b' }],
        [{ id: 'b' }, { id: 'c' }],
      ],
      (x) => x.id,
    )
    expect(fused[0]!.item.id).toBe('b')
  })

  test('hybridSearch caches embeddings in bun:sqlite and falls back to lexical when endpoint fails', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fellow-embed-'))
    let httpCalls = 0
    const server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      async fetch(req) {
        httpCalls++
        const body = (await req.json()) as { input: string[] }
        return Response.json({
          data: body.input.map((text, index) => ({
            index,
            embedding: text.includes('invoice') ? [1, 0] : [0, 1],
          })),
        })
      },
    })
    const items: SearchItem[] = [
      { kind: 'route', name: 'billing.invoice.get', file: 'a.ts', summary: 'invoice', text: 'invoice receipt payment' },
      { kind: 'route', name: 'users.list', file: 'b.ts', summary: 'users', text: 'users accounts list' },
    ]
    const lexical: SearchResult[] = [
      { kind: 'route', name: 'users.list', file: 'b.ts', summary: 'users', score: 1 },
      { kind: 'route', name: 'billing.invoice.get', file: 'a.ts', summary: 'invoice', score: 0.5 },
    ]
    try {
      const cfg = { url: `http://127.0.0.1:${server.port}/v1`, model: 'test-embed' }
      const first = await hybridSearch(dir, items, 'invoice', lexical, 5, cfg)
      expect(first.mode).toBe('hybrid')
      expect(first.results[0]!.name).toBe('billing.invoice.get')
      expect(httpCalls).toBe(1)

      const second = await hybridSearch(dir, items, 'invoice', lexical, 5, cfg)
      expect(second.mode).toBe('hybrid')
      expect(second.cachedHits).toBe(3)
      expect(httpCalls).toBe(1) // served completely from bun:sqlite cache

      const fallback = await hybridSearch(dir, items, 'uncached-query', lexical, 5, { url: 'http://127.0.0.1:1', model: 'bad', timeoutMs: 200 })
      expect(fallback.mode).toBe('lexical')
      expect(fallback.results[0]!.name).toBe('users.list')
    } finally {
      server.stop(true)
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('buildPack expands 1-hop contract-graph links within budget', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fellow-graph-'))
    const routeFile = join(dir, 'route.ts')
    const migFile = join(dir, '0001_create_items.sql')
    await Bun.write(routeFile, 'export const route = "items.create"')
    await Bun.write(migFile, 'create table items (id uuid primary key);')
    try {
      const items: SearchItem[] = [
        { kind: 'route', name: 'items.create', file: 'route.ts', source: routeFile, links: ['0001_create_items.sql'], summary: 'create item', text: 'items create' },
        { kind: 'migration', name: '0001_create_items', file: '0001_create_items.sql', source: migFile, summary: 'creates items', text: 'items table' },
      ]
      const pack = buildPack(items, 'items create', 2000)
      expect(pack.entries.some((e) => e.source.file === '0001_create_items.sql' && e.reason === 'contract-link items.create')).toBe(true)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
