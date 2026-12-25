import { SQL } from 'bun'

/** The database of a connection string as a person reads it: `"records" at db.example.org:5432`. */
export function placeOf(url: string): string {
  const { hostname, port, pathname } = new URL(url)
  return `"${decodeURIComponent(pathname.slice(1))}" at ${hostname || 'localhost'}:${port || 5432}`
}

/** Which database answers: the same one has the same number in a server that started at the same instant. */
async function identity(url: string): Promise<string> {
  const client = new SQL({ url, max: 1, connectionTimeout: 10 })
  try {
    const [row] = (await client.unsafe(`select extract(epoch from pg_postmaster_start_time()) || ' ' || oid as id from pg_database where datname = current_database()`)) as { id: string }[]
    return row!.id
  } catch (cause) {
    throw new Error(`${placeOf(url)} did not answer: ${(cause as Error).message}`)
  } finally {
    await client.close()
  }
}

/**
 * Why `DATABASE_DIRECT_URL` cannot stand for `DATABASE_URL`, or null when both lead to the same database: the first goes
 * around a pooler, so their addresses differ, and one left in `.env` may lead to another database altogether.
 */
export async function directProblem(): Promise<string | null> {
  const { DATABASE_URL: url, DATABASE_DIRECT_URL: direct } = process.env
  if (!url || !direct || direct === url) return null
  try {
    const [one, other] = await Promise.all([identity(url), identity(direct)])
    return one === other ? null : `DATABASE_DIRECT_URL leads to ${placeOf(direct)}, and DATABASE_URL to another database, ${placeOf(url)}.`
  } catch (cause) {
    return `DATABASE_DIRECT_URL could not be compared with DATABASE_URL: ${(cause as Error).message}.`
  }
}
