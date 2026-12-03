import { expect, test } from 'bun:test'
import { total } from '../services/pricing'

test('total', () => expect(total([1, 2])).toBe(3))
