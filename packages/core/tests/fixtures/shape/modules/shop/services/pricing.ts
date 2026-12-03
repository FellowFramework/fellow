/**
 * Prices.
 * @example total([1, 2])
 */
export function total(values: number[]): number {
  return values.reduce((sum, value) => sum + value, 0)
}

// @deprecated comments never count as decorators
export function cheapest(values: number[]) {
  return discount(Math.min(...values))
}

const discount = (value: number) => value * 0.9
