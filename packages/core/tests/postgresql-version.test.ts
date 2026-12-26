import { expect, test } from 'bun:test'
import { postgresqlIsSupported } from '../src'

test('PostgreSQL 19 and newer are supported, and nothing older', () => {
  for (const version of ['19.0', '19.3 (Debian 19.3-1.pgdg13+1)', '20beta1', '19rc1']) expect([version, postgresqlIsSupported(version)]).toEqual([version, true])
  for (const version of ['18.4', '17.2', '16.11 (Ubuntu)', '9.6.24', '']) expect([version, postgresqlIsSupported(version)]).toEqual([version, false])
})
