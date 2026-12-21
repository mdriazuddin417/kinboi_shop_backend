// Preserve the original imports for callers outside the feature folders.
import {
  categorySchema,
  couponSchema,
} from "./server/features/catalog/catalog.schema";
import { productSchema } from "./server/features/catalog/product.schema";
import { settingsSchema } from "./server/features/settings/settings.schema";

export { phone } from "./server/common/validation";
export type { Catalog } from "./server/features/catalog/catalog.schema";
export { changeStock } from "./server/features/catalog/inventory";
export {
  optionName,
  type OptionRow,
  type Product,
} from "./server/features/catalog/product.schema";
export { address, basket } from "./server/features/orders/order.schema";
export { transitions } from "./server/features/orders/order-status";
export { calculate } from "./server/features/orders/pricing";

export const schemas = {
  products: productSchema,
  categories: categorySchema,
  coupons: couponSchema,
  settings: settingsSchema,
};
