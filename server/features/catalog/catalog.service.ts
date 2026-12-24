import { BadRequestException } from "@nestjs/common";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import type { ActionBody } from "../../common/validation";
import type { Store } from "../../database/store.types";
import { settingsSchema } from "../settings/settings.schema";
import {
  applyMarginGuardToProduct,
  getMarginGuardConfig,
} from "../imports/margin-guard";
import {
  categorySchema,
  couponSchema,
  type Category,
  type Coupon,
} from "./catalog.schema";
import { productSchema, type Product } from "./product.schema";

const groupSchema = z.enum(["products", "categories", "coupons", "settings"]);

function findEntry<T extends { id: string }>(rows: T[], body: ActionBody) {
  const current = rows.find((entry) => entry.id === body.id);
  if (body.id && !current) throw new BadRequestException("Entry not found");
  if (current && body.previous && !isDeepStrictEqual(body.previous, current)) {
    throw new BadRequestException(
      "This item changed. Reopen it to get the latest stock and try again.",
    );
  }
  return current;
}

function key(entry: Product | Category | Coupon) {
  return ("code" in entry ? entry.code : entry.name).toLowerCase();
}

function saveEntry<T extends Product | Category | Coupon>(
  rows: T[],
  current: T | undefined,
  next: T,
) {
  if (rows.some((row) => row !== current && key(row) === key(next))) {
    throw new BadRequestException("Already exists");
  }
  if (current) Object.assign(current, next);
  else rows.unshift(next);
}

function saveProduct(store: Store, body: ActionBody) {
  const current = findEntry(store.products, body);
  const data = productSchema.parse(body.data);
  if (data.options?.length) {
    data.variants = "";
    data.stock = data.options.reduce((total, row) => total + row.stock, 0);
  }
  if (current?.options?.length && !data.options) {
    throw new BadRequestException(
      "Reload the product editor before changing this product.",
    );
  }

  if (body.createCategory === true) {
    const match = store.categories.find(
      (category) => category.name.toLowerCase() === data.category.toLowerCase(),
    );
    if (match) data.category = match.name;
    else store.categories.push({ id: randomUUID(), name: data.category });
  } else if (
    !store.categories.some((category) => category.name === data.category)
  ) {
    throw new BadRequestException("Choose a category");
  }
  const nextProduct: Product = {
    ...data,
    ...(current?.createdAt !== undefined
      ? { createdAt: data.createdAt ?? current.createdAt }
      : !current
        ? { createdAt: data.createdAt ?? Date.now() }
        : {}),
    id: current?.id ?? randomUUID(),
  };
  if (nextProduct.source_cost !== null && nextProduct.source_cost !== undefined) {
    const { minMarginPercent, mode } = getMarginGuardConfig(store.settings);
    applyMarginGuardToProduct(nextProduct, minMarginPercent, mode);
  }
  saveEntry(store.products, current, nextProduct);
}

function saveCategory(store: Store, body: ActionBody) {
  const current = findEntry(store.categories, body);
  const previousName = current?.name;
  const { name } = categorySchema.parse(body.data);
  saveEntry(store.categories, current, {
    name,
    id: current?.id ?? randomUUID(),
  });
  if (previousName) {
    for (const product of store.products) {
      if (product.category === previousName) product.category = name;
    }
  }
}

export function saveCatalogEntry(store: Store, body: ActionBody) {
  switch (groupSchema.parse(body.group)) {
    case "products":
      return saveProduct(store, body);
    case "categories":
      return saveCategory(store, body);
    case "coupons": {
      const current = findEntry(store.coupons, body);
      saveEntry(store.coupons, current, {
        ...couponSchema.parse(body.data),
        id: current?.id ?? randomUUID(),
      });
      break;
    }
    case "settings":
      store.settings = settingsSchema.parse(body.data);
      break;
  }
}

export function deleteCatalogEntry(store: Store, body: ActionBody) {
  const group = groupSchema.exclude(["settings"]).parse(body.group);
  const rows = store[group];
  const entry = findEntry<Product | Category | Coupon>(rows, body);
  if (!entry) throw new BadRequestException("Select an entry");
  if (
    group === "categories" &&
    "name" in entry &&
    store.products.some((product) => product.category === entry.name)
  ) {
    throw new BadRequestException("Move products to another category first");
  }
  if (
    group === "products" &&
    store.orders.some((order) =>
      order.items.some((item) => item.id === entry.id),
    )
  ) {
    throw new BadRequestException(
      "This product has orders. Disable it instead.",
    );
  }
  rows.splice(
    rows.findIndex((row) => row.id === entry.id),
    1,
  );
}
