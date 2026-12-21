import { z } from "zod";
import { title, amount } from "../../common/validation";
import type { Settings } from "../settings/settings.schema";
import type { Product } from "./product.schema";

export const categorySchema = z.object({ name: title });
export const couponSchema = z.object({
  code: title.toUpperCase(),
  percent: amount.min(1).max(100),
  minimum: amount,
  active: z.boolean(),
});

export type Category = z.infer<typeof categorySchema> & { id: string };
export type Coupon = z.infer<typeof couponSchema> & { id: string };

export interface Catalog {
  products: Product[];
  categories: Category[];
  coupons: Coupon[];
  settings: Settings;
}
