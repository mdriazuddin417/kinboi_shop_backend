import { BadRequestException, ForbiddenException } from "@nestjs/common";
import { randomUUID } from "node:crypto";
import type { z } from "zod";
import { label, type ActionBody } from "../../common/validation";
import type { User } from "../auth/auth.service";
import type { Catalog } from "../catalog/catalog.schema";
import { changeStock } from "../catalog/inventory";
import { transitions } from "./order-status";
import { address, basket } from "./order.schema";
import { calculate } from "./pricing";

export type Order = ReturnType<typeof calculate> &
  z.infer<typeof address> & {
    id: string;
    user: string;
    date: string;
    status: string;
    history: { date: string; status: string }[];
    paid: boolean;
  };

type OrderStore = Catalog & { orders: Order[] };
const RETURN_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

export function quote(store: Catalog, body: ActionBody) {
  return calculate(store, basket.parse(body));
}

export function checkout(store: OrderStore, body: ActionBody, user?: User) {
  const totals = quote(store, body);
  if (totals.total !== body.total) {
    throw new BadRequestException("Prices changed. Check the total again.");
  }
  const details = address.parse(body);
  for (const item of totals.items) {
    // The quote verified every product and option on this same draft.
    const product = store.products.find((p) => p.id === item.id)!;
    changeStock(product, item.variant, -item.qty);
  }
  const date = new Date().toISOString();
  const order: Order = {
    ...details,
    ...totals,
    id: "KB-" + randomUUID().slice(0, 8).toUpperCase(),
    date,
    user: user?.id ?? "",
    paid: false,
    status: "Pending",
    history: [{ status: "Pending", date }],
  };
  store.orders.unshift(order);
  return order;
}

export function track(orders: Order[], body: ActionBody, user?: User) {
  const id = label.parse(body.id).toUpperCase();
  const order = orders.find(
    (o) =>
      o.id === id &&
      (user?.admin || o.user === user?.id || o.phone === body.phone),
  );
  if (!order)
    throw new BadRequestException("Check your order ID and phone number");
  return order;
}

export function changeStatus(store: OrderStore, body: ActionBody, user?: User) {
  const order = track(store.orders, body, user);
  const status = label.parse(body.status);
  if (!user?.admin && !["Cancelled", "Return requested"].includes(status)) {
    throw new ForbiddenException();
  }
  if (!transitions[order.status]?.includes(status)) {
    throw new BadRequestException("Status change unavailable");
  }
  if (status === "Return requested") {
    const delivery = order.history.find((h) => h.status === "Delivered");
    if (
      !delivery ||
      Date.now() - Date.parse(delivery.date) > RETURN_WINDOW_MS
    ) {
      throw new BadRequestException("Return window closed");
    }
  }
  if (status === "Returned" || status === "Cancelled") {
    for (const item of order.items) {
      const product = store.products.find((p) => p.id === item.id);
      if (product) changeStock(product, item.variant, item.qty);
    }
  }
  order.status = status;
  order.history.push({ status, date: new Date().toISOString() });
  return order;
}

export function deleteOrder(store: OrderStore, body: ActionBody) {
  const order = store.orders.find((entry) => entry.id === body.id);
  if (!order) throw new BadRequestException("Order not found");

  if (order.status === "Pending" || order.status === "Confirmed") {
    for (const item of order.items) {
      const product = store.products.find((entry) => entry.id === item.id);
      if (product) changeStock(product, item.variant, item.qty);
    }
  }

  store.orders.splice(store.orders.indexOf(order), 1);
}

export function deliveredSales(
  orders: Order[],
  previousSales?: Record<string, number>,
) {
  const sales: Record<string, number> = { ...previousSales };
  for (const order of orders) {
    if (order.status !== "Delivered") continue;
    for (const item of order.items) {
      sales[item.id] = (sales[item.id] || 0) + item.qty;
    }
  }
  return sales;
}
