import { injectable } from 'tsyringe'
import { total } from './pricing'

@injectable()
export class Orders {
  sum(values: number[]) {
    return total(values)
  }
}

export async function listOrders(limit: number, offset?: number) {
  return await queryOrders(limit, offset)
}

async function queryOrders(limit: number, offset = 0) {
  return { limit, offset }
}
