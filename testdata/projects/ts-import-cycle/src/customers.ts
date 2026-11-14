import { ordersOf } from "./orders.ts";

export function customerOrders(customer: string): string[] {
  return ordersOf(customer);
}

export function customerName(customer: string): string {
  return `customer ${customer}`;
}
