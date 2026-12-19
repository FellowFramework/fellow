import { existsSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { Database } from 'bun:sqlite'
import { hashContent } from './snapshot'
import type { SearchItem, SearchResult } from './search'

export interface EmbeddingConfig {
  url: string
  apiKey?: string
  model: string
  timeoutMs?: number
}

export function embeddingConfigFromEnv(env: NodeJS.ProcessEnv = process.env): EmbeddingConfig | null {
  const base = env.FELLOW_EMBEDDINGS_URL?.trim()
  if (!base) return null
  return {
    url: base.replace(/\/+$/, ''),
    apiKey: env.FELLOW_EMBEDDINGS_API_KEY?.trim() || undefined,
    model: env.FELLOW_EMBEDDINGS_MODEL?.trim() || 'text-embedding-3-small',
    timeoutMs: 8_000,
  }
}

export function cosineSimilarity(a: Float32Array, b: Float32Array): number {
  const len = Math.min(a.length, b.length)
  if (len === 0) return 0
  let dot = 0
  let normA = 0
  let normB = 0
  for (let i = 0; i < len; i++) {
    dot += a[i]! * b[i]!
    normA += a[i]! * a[i]!
    normB += b[i]! * b[i]!
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB)
  return denom === 0 ? 0 : dot / denom
}

/** Merges multiple ranked lists using Reciprocal Rank Fusion (`1 / (k + rank)`). */
export function rankWithRrf<T>(lists: T[][], keyOf: (item: T) => string, k = 60): { item: T; score: number }[] {
  const scores = new Map<string, { item: T; score: number }>()
  for (const list of lists) {
    for (let i = 0; i < list.length; i++) {
      const item = list[i]!
      const key = keyOf(item)
      const current = scores.get(key)
      const add = 1 / (k + i + 1)
      if (current) current.score += add
      else scores.set(key, { item, score: add })
    }
  }
  return [...scores.values()].sort((a, b) => b.score - a.score)
}

function openCache(dbPath: string): Database {
  const dir = dirname(dbPath)
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  const db = new Database(dbPath)
  db.run(`
    create table if not exists embeddings_cache (
      model text not null,
      dimensions integer not null,
      content_sha text not null,
      vector blob not null,
      primary key (model, dimensions, content_sha)
    )
  `)
  return db
}

async function fetchEmbeddings(inputs: string[], config: EmbeddingConfig): Promise<number[][]> {
  const endpoint = config.url.endsWith('/embeddings') ? config.url : `${config.url}/embeddings`
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(config.apiKey ? { authorization: `Bearer ${config.apiKey}` } : {}),
    },
    body: JSON.stringify({ model: config.model, input: inputs }),
    signal: AbortSignal.timeout(config.timeoutMs ?? 8_000),
  })
  if (!response.ok) throw new Error(`Embeddings endpoint returned HTTP ${response.status}`)
  const payload = (await response.json()) as { data?: { embedding?: number[]; index?: number }[] }
  const rows = [...(payload.data ?? [])].sort((a, b) => (a.index ?? 0) - (b.index ?? 0))
  return rows.map((row) => row.embedding ?? [])
}

function itemKey(item: Pick<SearchItem, 'kind' | 'name' | 'file'>): string {
  return `${item.kind}:${item.name}:${item.file}`
}

/**
 * Optional zero-bloat hybrid retrieval combining BM25 results with cached cosine similarity
 * stored in `.fellow/embeddings.sqlite` via `bun:sqlite`. Falls back silently to BM25 when
 * `FELLOW_EMBEDDINGS_URL` is unset or unreachable.
 */
export async function hybridSearch(
  root: string,
  items: SearchItem[],
  query: string,
  lexical: SearchResult[],
  limit = 10,
  config: EmbeddingConfig | null = embeddingConfigFromEnv(),
): Promise<{ results: SearchResult[]; mode: 'lexical' | 'hybrid'; cachedHits: number }> {
  if (!config || items.length === 0) {
    return { results: lexical.slice(0, limit), mode: 'lexical', cachedHits: 0 }
  }
  const dbPath = join(root, '.fellow', 'embeddings.sqlite')
  let db: Database | undefined
  try {
    db = openCache(dbPath)
    const selectOne = db.query<{ dimensions: number; vector: Uint8Array }, [string, string]>(
      'select dimensions, vector from embeddings_cache where model = ?1 and content_sha = ?2 limit 1',
    )
    const upsertOne = db.query<unknown, [string, number, string, Uint8Array]>(
      'insert or replace into embeddings_cache (model, dimensions, content_sha, vector) values (?1, ?2, ?3, ?4)',
    )

    const querySha = hashContent(query)
    const vectors = new Map<string, Float32Array>()
    const missing: { sha: string; text: string }[] = []
    let cachedHits = 0

    const cachedQuery = selectOne.get(config.model, querySha)
    if (cachedQuery) {
      cachedHits++
      vectors.set(querySha, new Float32Array(cachedQuery.vector.buffer, cachedQuery.vector.byteOffset, cachedQuery.dimensions))
    } else {
      missing.push({ sha: querySha, text: query })
    }

    const candidates = items.slice(0, 150)
    const candidateShas = candidates.map((item) => {
      const text = `${item.kind} ${item.name} ${item.summary} ${item.text.slice(0, 600)}`
      return { item, sha: hashContent(text), text }
    })

    for (const entry of candidateShas) {
      const cached = selectOne.get(config.model, entry.sha)
      if (cached) {
        cachedHits++
        vectors.set(entry.sha, new Float32Array(cached.vector.buffer, cached.vector.byteOffset, cached.dimensions))
      } else {
        missing.push({ sha: entry.sha, text: entry.text })
      }
    }

    if (missing.length > 0) {
      const fetched = await fetchEmbeddings(
        missing.map((m) => m.text),
        config,
      )
      for (let i = 0; i < missing.length; i++) {
        const vec = new Float32Array(fetched[i] ?? [])
        if (vec.length === 0) continue
        vectors.set(missing[i]!.sha, vec)
        upsertOne.run(config.model, vec.length, missing[i]!.sha, new Uint8Array(vec.buffer, vec.byteOffset, vec.byteLength))
      }
    }

    const queryVec = vectors.get(querySha)
    if (!queryVec) return { results: lexical.slice(0, limit), mode: 'lexical', cachedHits }

    const semantic = candidateShas
      .map(({ item, sha }) => {
        const vec = vectors.get(sha)
        const { text: _t, source: _s, ...rest } = item
        return { item: { ...rest, score: vec ? Math.round(cosineSimilarity(queryVec, vec) * 1000) / 1000 : 0 } as SearchResult, sim: vec ? cosineSimilarity(queryVec, vec) : -1 }
      })
      .filter((entry) => entry.sim > 0)
      .sort((a, b) => b.sim - a.sim)
      .map((entry) => entry.item)

    const fused = rankWithRrf([lexical, semantic], itemKey)
    return {
      results: fused.slice(0, limit).map(({ item, score }) => ({ ...item, score: Math.round(score * 10000) / 10000 })),
      mode: 'hybrid',
      cachedHits,
    }
  } catch {
    return { results: lexical.slice(0, limit), mode: 'lexical', cachedHits: 0 }
  } finally {
    db?.close()
  }
}
