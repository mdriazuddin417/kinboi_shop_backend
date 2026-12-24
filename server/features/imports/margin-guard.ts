import type { Store } from "../../database/store.types";
import type { MarginAlert, Product } from "../catalog/product.schema";
import type { Settings } from "../settings/settings.schema";

export const DEFAULT_MIN_MARGIN_PERCENT = 15;
export type MarginGuardMode = "flag" | "auto_reprice";

export function getMarginGuardConfig(settings: Settings): {
  minMarginPercent: number;
  mode: MarginGuardMode;
} {
  const minMarginPercent =
    typeof settings.minMarginPercent === "number" &&
    Number.isFinite(settings.minMarginPercent)
      ? settings.minMarginPercent
      : DEFAULT_MIN_MARGIN_PERCENT;
  const mode: MarginGuardMode =
    settings.marginGuardMode === "auto_reprice" ? "auto_reprice" : "flag";
  return { minMarginPercent, mode };
}

export function calculateMarginPercent(price: number, cost: number): number {
  if (price <= 0) return 0;
  return Number((((price - cost) / price) * 100).toFixed(1));
}

export function recommendedPriceForMargin(
  cost: number,
  minMarginPercent: number,
): number {
  if (cost <= 0) return 1;
  const clamped = Math.min(Math.max(minMarginPercent, 0), 95);
  if (clamped === 0) return Math.ceil(cost);
  const price = Math.ceil(cost / (1 - clamped / 100));
  return Math.max(price, 1);
}

export interface MarginGuardOutcome {
  flagged: boolean;
  repriced: boolean;
  oldPrice: number;
  newPrice: number;
  currentMarginPercent: number;
  minMarginPercent: number;
  recommendedPrice: number;
  alert?: MarginAlert;
}

export function applyMarginGuardToProduct(
  product: Product,
  minMarginPercent: number,
  mode: MarginGuardMode,
): MarginGuardOutcome | null {
  const cost = product.source_cost;
  if (cost === null || cost === undefined || cost <= 0 || minMarginPercent <= 0) {
    if (product.marginAlert) delete product.marginAlert;
    return null;
  }

  const oldPrice = product.price;
  const currentMarginPercent = calculateMarginPercent(oldPrice, cost);
  const recommendedPrice = recommendedPriceForMargin(cost, minMarginPercent);

  if (currentMarginPercent >= minMarginPercent) {
    if (product.marginAlert) delete product.marginAlert;
    return {
      flagged: false,
      repriced: false,
      oldPrice,
      newPrice: oldPrice,
      currentMarginPercent,
      minMarginPercent,
      recommendedPrice,
    };
  }

  if (mode === "auto_reprice" && recommendedPrice > oldPrice) {
    product.price = recommendedPrice;
    if (product.original > 0 && product.original < recommendedPrice) {
      product.original = 0;
    }
    delete product.marginAlert;
    return {
      flagged: false,
      repriced: true,
      oldPrice,
      newPrice: recommendedPrice,
      currentMarginPercent: calculateMarginPercent(recommendedPrice, cost),
      minMarginPercent,
      recommendedPrice,
    };
  }

  const alert: MarginAlert = {
    flagged: true,
    currentMarginPercent,
    minMarginPercent,
    cost,
    price: oldPrice,
    recommendedPrice,
    reason:
      cost >= oldPrice
        ? `Supplier cost (৳${cost}) meets or exceeds selling price (৳${oldPrice}).`
        : `Profit margin (${currentMarginPercent}%) is below minimum ${minMarginPercent}%.`,
    updatedAt: Date.now(),
  };
  product.marginAlert = alert;

  return {
    flagged: true,
    repriced: false,
    oldPrice,
    newPrice: oldPrice,
    currentMarginPercent,
    minMarginPercent,
    recommendedPrice,
    alert,
  };
}

export function runMarginGuardSweep(
  store: Store,
  options: { minMarginPercent?: number; autoReprice?: boolean } = {},
) {
  const config = getMarginGuardConfig(store.settings);
  const minMarginPercent =
    options.minMarginPercent !== undefined
      ? Math.min(Math.max(options.minMarginPercent, 0), 95)
      : config.minMarginPercent;
  const mode: MarginGuardMode =
    options.autoReprice !== undefined
      ? options.autoReprice
        ? "auto_reprice"
        : "flag"
      : config.mode;

  let checked = 0;
  let flaggedCount = 0;
  let repricedCount = 0;
  const items: {
    id: string;
    name: string;
    status: "ok" | "flagged" | "repriced";
    oldPrice: number;
    newPrice: number;
    cost: number;
    marginPercent: number;
    recommendedPrice: number;
  }[] = [];

  for (const product of store.products) {
    if (product.source_cost === null || product.source_cost === undefined) {
      continue;
    }
    checked++;
    const outcome = applyMarginGuardToProduct(product, minMarginPercent, mode);
    if (!outcome) continue;
    if (outcome.repriced) {
      repricedCount++;
      items.push({
        id: product.id,
        name: product.name,
        status: "repriced",
        oldPrice: outcome.oldPrice,
        newPrice: outcome.newPrice,
        cost: product.source_cost,
        marginPercent: outcome.currentMarginPercent,
        recommendedPrice: outcome.recommendedPrice,
      });
    } else if (outcome.flagged) {
      flaggedCount++;
      items.push({
        id: product.id,
        name: product.name,
        status: "flagged",
        oldPrice: outcome.oldPrice,
        newPrice: outcome.newPrice,
        cost: product.source_cost,
        marginPercent: outcome.currentMarginPercent,
        recommendedPrice: outcome.recommendedPrice,
      });
    }
  }

  return {
    checked,
    minMarginPercent,
    mode,
    flaggedCount,
    repricedCount,
    items,
  };
}
