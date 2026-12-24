import type { Store } from "../database/store.types";
import { publicUser, type User } from "../features/auth/auth.service";
import { deliveredSales } from "../features/orders/orders.service";

export function publicProducts(store: Readonly<Store>) {
  return store.products
    .filter((p) => p.active)
    .map(
      ({
        source_item,
        source_sku,
        source_cost,
        source_suggested,
        source_available,
        source_synced_at,
        marginAlert,
        competitorPrices,
        ...product
      }) => product,
    );
}

export function shopView(store: Readonly<Store>, user?: User) {
  const admin = user?.admin;
  return {
    version: store.version,
    sales: deliveredSales(store.orders, store.sampleSales),
    user: user && publicUser(user),
    settings: store.settings,
    categories: store.categories,
    products: admin ? store.products : publicProducts(store),
    orders: admin
      ? store.orders
      : store.orders.filter((o) => user && o.user === user.id),
    reviews: store.reviews
      .filter((review) => admin || review.approved)
      .map(({ user, ...review }) => review),
    ...(admin && {
      coupons: store.coupons,
      users: store.users.map(publicUser),
      tickets: store.tickets,
    }),
  };
}
