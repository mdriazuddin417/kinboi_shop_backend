import type { Accounts } from "../features/auth/auth.service";
import type { Catalog } from "../features/catalog/catalog.schema";
import type { Order } from "../features/orders/orders.service";
import type { Review } from "../features/reviews/reviews.service";
import type { Ticket } from "../features/support/support.service";

export interface Store extends Catalog, Accounts {
  version: number;
  orders: Order[];
  reviews: Review[];
  tickets: Ticket[];
  // Older stores may have a sales baseline in addition to delivered orders.
  sampleSales?: Record<string, number>;
}
