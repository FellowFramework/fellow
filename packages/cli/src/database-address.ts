import { SQL } from 'bun'
import { getPool } from '@fellowframework/core'

/** The database of a connection string as a person reads it: `"records" at db.example.org:5432`. */
export function placeOf(url: string): string {
  const { hostname, port, pathname, search } = new URL(url)
  // The parameters are shown as they are: they may lead to another server, and the driver decides that.
  return `"${decodeURIComponent(pathname.slice(1))}" at ${hostname || 'localhost'}:${port || 5432}${search.replace(/(?<=[?&][^=&]*pass[^=&]*=)[^&]*/gi, '***')}`
}

/** A connection string without the password, which changes while the database is the same. */
export function withoutPassword(url: string): string {
  const address = new URL(url)
  address.password = ''
  address.search = address.search.replace(/(?<=[?&])password=[^&]*&?/gi, '')
  return address.href
}

/**
 * Which database `DATABASE_URL` leads to: the number its server was born with, and its own number there. A restore into
 * another one does not bring them. Where the role may not read the first, as in a managed service, it is the address.
 */
export async function databaseId(): Promise<string> {
  try {
    const [row] = (await getPool()`select system_identifier || '/' || (select oid from pg_database where datname = current_database()) as id from pg_control_system()`) as { id: string }[]
    return row!.id
  } catch (cause) {
    if (!/^(?:42|0A)/.test(String((cause as { errno?: unknown }).errno))) throw cause
    return withoutPassword(process.env.DATABASE_URL!)
  }
}

/** Who answers: the same database has the same number in a server that started at the same instant. */
async function identity(url: string): Promise<{ id: string; role: string }> {
  const client = new SQL({ url, max: 1, connectionTimeout: 10 })
  try {
    const [row] = (await client.unsafe(`select extract(epoch from pg_postmaster_start_time()) || ' ' || oid as id, current_user as role from pg_database where datname = current_database()`)) as { id: string; role: string }[]
    return row!
  } catch (cause) {
    throw new Error(`${placeOf(url)} did not answer: ${(cause as Error).message}`)
  } finally {
    await client.close()
  }
}

/**
 * Why `DATABASE_DIRECT_URL` cannot stand for `DATABASE_URL`, or null when both lead to the same database: the first goes
 * around a pooler, so their addresses differ, and one left in `.env` may lead to another database altogether. With
 * `sameRole`, for what creates tables, both must also enter with the same role, which will own them.
 */
export async function directProblem({ sameRole = false } = {}): Promise<string | null> {
  const { DATABASE_URL: url, DATABASE_DIRECT_URL: direct } = process.env
  if (!url || !direct || direct === url) return null
  try {
    const [one, other] = await Promise.all([identity(url), identity(direct)])
    if (one.id !== other.id) return `DATABASE_DIRECT_URL leads to ${placeOf(direct)}, and DATABASE_URL to another database, ${placeOf(url)}.`
    return sameRole && one.role !== other.role ? `DATABASE_DIRECT_URL enters with the role "${other.role}", and DATABASE_URL with "${one.role}": the tables would belong to the first, and the application could not read them.` : null
  } catch (cause) {
    return `DATABASE_DIRECT_URL could not be compared with DATABASE_URL: ${(cause as Error).message}.`
  }
}
