import { describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { closeDb } from '@fellowframework/core'
import { assertLocalDbQueryAllowed, queryReadOnly, sanitizeDbRow } from '../src/agent/db-query'
import { assertReadOnlyQuery, explainQuery } from '../src/agent/explain'
import { sanitizeRelativePath, simulateChanges } from '../src/agent/simulate'

const hasDb = Boolean(process.env.DATABASE_URL)

describe('Bet 1: virtual change simulator (fellow simulate)', () => {
  test('sanitizeRelativePath blocks traversal, absolute paths, .env and .git', () => {
    const root = '/tmp/fellow-sim-root'
    expect(sanitizeRelativePath(root, 'modules/notes/routes/list.ts')).toBe('modules/notes/routes/list.ts')
    expect(() => sanitizeRelativePath(root, '../secret.ts')).toThrow()
    expect(() => sanitizeRelativePath(root, '/etc/passwd')).toThrow()
    expect(() => sanitizeRelativePath(root, '.env')).toThrow()
    expect(() => sanitizeRelativePath(root, '.git/config')).toThrow()
  })

  test('simulateChanges catches FW-MIG-003 RLS errors and auth.change without modifying disk', async () => {
    const scratch = join(import.meta.dir, `.tmp-sim-${process.pid}`)
    mkdirSync(join(scratch, 'modules/notes/migrations'), { recursive: true })
    symlinkSync(join(import.meta.dir, '../../../examples/records/node_modules'), join(scratch, 'node_modules'), 'dir')
    writeFileSync(join(scratch, 'package.json'), '{"name":"sim-app","type":"module"}')
    writeFileSync(join(scratch, 'app.ts'), `import { defineApp } from '@fellowframework/core'\nexport default defineApp({ ssr: false })\n`)
    writeFileSync(
      join(scratch, 'modules/notes/module.ts'),
      `import { defineModule } from '@fellowframework/core'\nexport default defineModule({ id: 'notes', name: 'Notes', description: 'Notes', version: '0.1.0', fellow: '>=1.0.0-alpha.0' })\n`,
    )
    writeFileSync(join(scratch, 'modules/notes/public.ts'), 'export {}\n')
    try {
      const badMigration = 'modules/notes/migrations/0001_bad.sql'
      const bad = await simulateChanges(scratch, [
        { path: badMigration, content: 'create table notes_items (id uuid primary key, tenant_id uuid not null);\n' },
      ])
      expect(bad.safe).toBe(false)
      expect(bad.diagnostics.some((d) => d.id === 'FW-MIG-003')).toBe(true)
      expect(existsSync(join(scratch, badMigration))).toBe(false)

      const goodMigration = 'modules/notes/migrations/0001_good.sql'
      const good = await simulateChanges(scratch, [
        {
          path: goodMigration,
          content:
            'create table notes_items (id uuid primary key, tenant_id uuid not null);\nalter table notes_items enable row level security;\nalter table notes_items force row level security;\n',
        },
      ])
      expect(good.safe).toBe(true)
      expect(good.diagnostics.filter((d) => d.severity === 'error')).toEqual([])
      expect(existsSync(join(scratch, goodMigration))).toBe(false)
    } finally {
      rmSync(scratch, { recursive: true, force: true })
    }
  })
})

describe('Bet 2: strictly read-only db:explain', () => {
  test('assertReadOnlyQuery allows SELECT/WITH/TABLE and blocks mutations and multi-statements', () => {
    expect(assertReadOnlyQuery('SELECT * FROM notes WHERE action = \'delete\'')).toContain('SELECT * FROM notes')
    expect(assertReadOnlyQuery('WITH x AS (SELECT 1) SELECT * FROM x;')).toBe('WITH x AS (SELECT 1) SELECT * FROM x')
    expect(assertReadOnlyQuery('TABLE fellow_tenants')).toBe('TABLE fellow_tenants')
    expect(() => assertReadOnlyQuery('DELETE FROM notes')).toThrow()
    expect(() => assertReadOnlyQuery('SELECT 1; DROP TABLE notes')).toThrow()
    expect(() => assertReadOnlyQuery('SET app.tenant_id = \'x\'')).toThrow()
    expect(() => assertReadOnlyQuery('WITH d AS (DELETE FROM notes RETURNING *) SELECT * FROM d')).toThrow()
    expect(assertReadOnlyQuery('SELECT /* /* nested */ delete */ 1')).toBe('SELECT /* /* nested */ delete */ 1')
    expect(assertReadOnlyQuery('SELECT E\'foo\\\'; DROP TABLE notes --\'')).toBe('SELECT E\'foo\\\'; DROP TABLE notes --\'')
    expect(assertReadOnlyQuery('SELECT $$delete from notes$$ AS label')).toBe('SELECT $$delete from notes$$ AS label')
    expect(assertReadOnlyQuery('SELECT 1 AS "delete"')).toBe('SELECT 1 AS "delete"')
    expect(() => assertReadOnlyQuery('SELECT /* /* unclosed */ 1')).toThrow()
    expect(() => assertReadOnlyQuery('SELECT /* /* nested */ */ 1; DROP TABLE notes')).toThrow()
  })

  test.skipIf(!hasDb)('explainQuery returns JSON plan inside a read-only rolled-back transaction', async () => {
    try {
      const result = await explainQuery('select 1 as ok')
      expect(result.readOnly).toBe(true)
      expect(Array.isArray(result.plan)).toBe(true)
    } finally {
      await closeDb()
    }
  })

  test('db:query guards production, masks sensitive columns and normalizes typed arrays (oven-sh/bun#51179)', () => {
    expect(() => assertLocalDbQueryAllowed({ NODE_ENV: 'production' })).toThrow()
    expect(() => assertLocalDbQueryAllowed({ FELLOW_ENV: 'production' })).toThrow()
    const clean = sanitizeDbRow(
      {
        id: '1',
        password_hash: 'argon2...',
        api_token: 'tok',
        senha: '123',
        tags: new Int32Array([1, 2, 3]),
        weights: new Float32Array([0.5, 1.5]),
        raw: new Uint8Array([1, 2, 3]),
      },
      ['senha'],
    )
    expect(clean.password_hash).toBe('[redacted]')
    expect(clean.api_token).toBe('[redacted]')
    expect(clean.senha).toBe('[redacted]')
    expect(clean.tags).toEqual([1, 2, 3])
    expect(clean.weights).toEqual([0.5, 1.5])
    expect(clean.raw).toBe('[bytes:3]')
  })

  test.skipIf(!hasDb)('queryReadOnly enforces forced LIMIT and normalizes repeated integer[] results', async () => {
    try {
      await queryReadOnly('select ARRAY[1, 2, 3]::integer[] as nums')
      const second = await queryReadOnly('select ARRAY[1, 2, 3]::integer[] as nums')
      expect(second.readOnly).toBe(true)
      expect(second.rows[0]!.nums).toEqual([1, 2, 3])
      expect(Array.isArray(second.rows[0]!.nums)).toBe(true)

      const limited = await queryReadOnly('select generate_series(1, 10) as n', { limit: 3 })
      expect(limited.rowCount).toBe(3)
      expect(limited.truncated).toBe(true)
    } finally {
      await closeDb()
    }
  })
})
