import { BadRequestException } from "@nestjs/common";
import type { z } from "zod";
import type { Catalog } from "../catalog/catalog.schema";
import { optionName, type Product } from "../catalog/product.schema";
import type { basket } from "./order.schema";

type Basket = z.infer<typeof basket>;
type BasketItem = Basket["items"][number];

function itemImage(product: Product, item: BasketItem) {
  if (product.options?.length) {
    const selected = product.options.find(
      (row) => optionName(row) === item.variant,
    );
    if (!selected) {
      throw new BadRequestException("Select an available product option");
    }
    if (selected.stock < item.qty) {
      throw new BadRequestException(
        `${product.name} · ${item.variant} has only ${selected.stock} left`,
      );
    }
    return selected.image || product.image;
  }

  // Older products store each option as a name and image separated by a pipe.
  if (!item.variant && !product.variants) return product.image;
  const choice = product.variants
    ?.split("\n")
    .map((line) => line.trim().split("|"))
    .find(([name]) => name === item.variant);
  if (!choice) throw new BadRequestException("Choose a valid product option");
  return choice[1] || product.image;
}

function priceItems(products: Product[], items: BasketItem[]) {
  const quantities = new Map<string, number>();
  const seen = new Set<string>();
  return items.map((item) => {
    const key = JSON.stringify([item.id, item.variant]);
    if (seen.has(key)) throw new BadRequestException("Duplicate item");
    seen.add(key);

    const product = products.find((p) => p.id === item.id && p.active);
    const quantity = (quantities.get(item.id) ?? 0) + item.qty;
    if (!product || quantity > product.stock) {
      throw new BadRequestException(
        (product?.name || "Item") + " is unavailable in that quantity",
      );
    }
    quantities.set(item.id, quantity);
    return {
      ...item,
      name: item.variant ? `${product.name} · ${item.variant}` : product.name,
      price: product.price,
      image: itemImage(product, item),
    };
  });
}

function couponDiscount(
  coupons: Catalog["coupons"],
  code: string,
  subtotal: number,
) {
  if (!code) return 0;
  const coupon = coupons.find((entry) => entry.code === code && entry.active);
  if (!coupon) throw new BadRequestException("Invalid coupon");
  if (subtotal < coupon.minimum) {
    throw new BadRequestException("Minimum spend ৳" + coupon.minimum);
  }
  return Math.round((subtotal * coupon.percent) / 100);
}

export function calculate(catalog: Catalog, basket: Basket) {
  const items = priceItems(catalog.products, basket.items);
  const subtotal = items.reduce((sum, item) => sum + item.price * item.qty, 0);
  const shipping = catalog.settings[basket.zone];
  const discount = couponDiscount(catalog.coupons, basket.code, subtotal);
  return {
    items,
    subtotal,
    shipping,
    discount,
    total: subtotal + shipping - discount,
    code: basket.code,
  };
}
