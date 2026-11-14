import { customerOrders } from "./customers.ts";
import { describe } from "./shapes.ts";

console.log(describe({ side: 2 }), customerOrders("c-1").length);
