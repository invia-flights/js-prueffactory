import { customerName } from "./customers.ts";

export function ordersOf(customer: string): string[] {
  return [`order of ${customerName(customer)}`];
}
