import { optionName, type Product } from "./product.schema";

export function changeStock(
  product: Product,
  variant: string | undefined,
  delta: number,
) {
  if (product.options?.length) {
    const choice = product.options.find((row) => optionName(row) === variant);
    if (!choice) return;
    choice.stock += delta;
  }
  product.stock += delta;
}
