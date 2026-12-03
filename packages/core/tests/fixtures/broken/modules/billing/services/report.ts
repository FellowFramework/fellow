import { sql } from '@fellow/core'
import { listOrders } from '../../sales/services/orders'

export const report = () => [listOrders(), sql`select * from sales_orders`]
