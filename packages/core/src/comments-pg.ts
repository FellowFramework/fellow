import { getPool } from './db'
import { COMMENTS_PG_SCHEMA, type CommentStore, type EdgeComment } from './edge'

interface PgCommentRow {
  id: string
  slug: string
  body: string
  author_id: string
  author_provider: string
  author_name: string
  author_handle: string | null
  author_avatar: string | null
  created_at: Date | string
}

function toComment(row: PgCommentRow): EdgeComment {
  const createdAt = row.created_at instanceof Date ? row.created_at.toISOString() : new Date(row.created_at).toISOString()
  return {
    id: row.id,
    slug: row.slug,
    body: row.body,
    author: {
      id: row.author_id,
      provider: row.author_provider === 'google' ? 'google' : 'github',
      name: row.author_name,
      ...(row.author_handle ? { handle: row.author_handle } : {}),
      ...(row.author_avatar ? { avatarUrl: row.author_avatar } : {}),
    },
    createdAt,
  }
}

/** Ensures the PostgreSQL 19 `fellow_comments` table and partial index exist (idempotent). */
export async function ensureCommentsSchema(): Promise<void> {
  const pool = getPool()
  await pool.unsafe(COMMENTS_PG_SCHEMA)
}

/**
 * PostgreSQL 19 `CommentStore` backed by Fellow's `Bun.SQL` pool.
 * Uses parameterized SQL exclusively and soft-deletes rows via `deleted_at`.
 */
export function createPostgresCommentStore(): CommentStore {
  return {
    async list(slug: string, limit = 100): Promise<EdgeComment[]> {
      const pool = getPool()
      const rows = (await pool`
        select id, slug, body, author_id, author_provider, author_name, author_handle, author_avatar, created_at
        from fellow_comments
        where slug = ${slug} and deleted_at is null
        order by created_at asc
        limit ${limit}
      `) as PgCommentRow[]
      return rows.map(toComment)
    },
    async create(comment: Omit<EdgeComment, 'canDelete'>): Promise<EdgeComment> {
      const pool = getPool()
      const [row] = (await pool`
        insert into fellow_comments (id, slug, body, author_id, author_provider, author_name, author_handle, author_avatar, created_at)
        values (
          ${comment.id}::uuid,
          ${comment.slug},
          ${comment.body},
          ${comment.author.id},
          ${comment.author.provider},
          ${comment.author.name},
          ${comment.author.handle ?? null},
          ${comment.author.avatarUrl ?? null},
          ${comment.createdAt}::timestamptz
        )
        returning id, slug, body, author_id, author_provider, author_name, author_handle, author_avatar, created_at
      `) as PgCommentRow[]
      return toComment(row!)
    },
    async findById(id: string): Promise<EdgeComment | null> {
      const pool = getPool()
      const [row] = (await pool`
        select id, slug, body, author_id, author_provider, author_name, author_handle, author_avatar, created_at
        from fellow_comments
        where id = ${id}::uuid and deleted_at is null
        limit 1
      `) as PgCommentRow[]
      return row ? toComment(row) : null
    },
    async remove(id: string): Promise<boolean> {
      const pool = getPool()
      const rows = (await pool`
        update fellow_comments
        set deleted_at = now()
        where id = ${id}::uuid and deleted_at is null
        returning id
      `) as { id: string }[]
      return rows.length > 0
    },
  }
}
