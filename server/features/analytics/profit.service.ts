import type { Store } from "../../database/store.types";
import type { Product } from "../catalog/product.schema";
import type { Order } from "../orders/orders.service";

export interface ProfitDashboardQuery {
  days?: number;
}

export interface ProductProfitRow {
  id: string;
  name: string;
  category: string;
  unitsSold: number;
  returnedUnits: number;
  grossRevenue: number;
  unitCost: number | null;
  totalCost: number;
  estimatedProfit: number;
  marginPercent: number | null;
  price: number;
  stock: number;
  marginFlagged: boolean;
}

export interface CouponRoiRow {
  code: string;
  percent: number;
  active: boolean;
  ordersCount: number;
  deliveredOrders: number;
  returnedOrders: number;
  grossSales: number;
  discountGiven: number;
  costOfGoods: number;
  netProfit: number;
  roiPercent: number | null;
}

function withinDays(order: Order, cutoffMs: number | null) {
  if (cutoffMs === null) return true;
  const ts = Date.parse(order.date);
  return Number.isFinite(ts) && ts >= cutoffMs;
}

export function buildProfitDashboard(
  store: Readonly<Store>,
  query: ProfitDashboardQuery = {},
) {
  const days =
    query.days !== undefined && Number.isFinite(query.days) && query.days > 0
      ? Math.min(Math.floor(query.days), 3650)
      : undefined;
  const cutoffMs = days ? Date.now() - days * 24 * 60 * 60 * 1000 : null;

  const productById = new Map<string, Product>(
    store.products.map((p) => [p.id, p]),
  );

  let deliveredOrders = 0;
  let returnedOrders = 0;
  let returnRequestedOrders = 0;
  let cancelledOrders = 0;
  let pipelineOrders = 0;

  let grossSales = 0;
  let shippingCollected = 0;
  let discountsGiven = 0;
  let totalCollected = 0;
  let knownCostTotal = 0;
  let missingCostUnits = 0;
  let unitsSold = 0;

  let returnedRevenueLost = 0;
  let returnShippingLoss = 0;

  let pipelineRevenue = 0;
  let pipelineCost = 0;

  const productStats = new Map<
    string,
    {
      id: string;
      name: string;
      unitsSold: number;
      returnedUnits: number;
      grossRevenue: number;
      totalCost: number;
      hasCost: boolean;
    }
  >();

  const couponStats = new Map<
    string,
    {
      code: string;
      ordersCount: number;
      deliveredOrders: number;
      returnedOrders: number;
      grossSales: number;
      discountGiven: number;
      costOfGoods: number;
      returnShippingLoss: number;
    }
  >();

  for (const coupon of store.coupons) {
    couponStats.set(coupon.code, {
      code: coupon.code,
      ordersCount: 0,
      deliveredOrders: 0,
      returnedOrders: 0,
      grossSales: 0,
      discountGiven: 0,
      costOfGoods: 0,
      returnShippingLoss: 0,
    });
  }

  const getProductStat = (id: string, fallbackName: string) => {
    let row = productStats.get(id);
    if (!row) {
      row = {
        id,
        name: fallbackName,
        unitsSold: 0,
        returnedUnits: 0,
        grossRevenue: 0,
        totalCost: 0,
        hasCost: false,
      };
      productStats.set(id, row);
    }
    return row;
  };

  for (const order of store.orders) {
    if (!withinDays(order, cutoffMs)) continue;

    const code = order.code?.trim().toUpperCase();
    let cStat = code ? couponStats.get(code) : undefined;
    if (code && !cStat) {
      cStat = {
        code,
        ordersCount: 0,
        deliveredOrders: 0,
        returnedOrders: 0,
        grossSales: 0,
        discountGiven: 0,
        costOfGoods: 0,
        returnShippingLoss: 0,
      };
      couponStats.set(code, cStat);
    }
    if (cStat) cStat.ordersCount++;

    if (order.status === "Delivered") {
      deliveredOrders++;
      grossSales += order.subtotal;
      shippingCollected += order.shipping;
      discountsGiven += order.discount;
      totalCollected += order.total;

      let orderCost = 0;
      for (const item of order.items) {
        const prod = productById.get(item.id);
        const unitCost = prod?.source_cost ?? null;
        const itemRevenue = item.price * item.qty;
        unitsSold += item.qty;

        const pStat = getProductStat(item.id, prod?.name || item.name);
        pStat.unitsSold += item.qty;
        pStat.grossRevenue += itemRevenue;

        if (unitCost !== null && unitCost !== undefined) {
          const itemCost = unitCost * item.qty;
          knownCostTotal += itemCost;
          orderCost += itemCost;
          pStat.totalCost += itemCost;
          pStat.hasCost = true;
        } else {
          missingCostUnits += item.qty;
        }
      }

      if (cStat) {
        cStat.deliveredOrders++;
        cStat.grossSales += order.subtotal;
        cStat.discountGiven += order.discount;
        cStat.costOfGoods += orderCost;
      }
    } else if (order.status === "Returned") {
      returnedOrders++;
      returnedRevenueLost += Math.max(0, order.subtotal - order.discount);
      returnShippingLoss += order.shipping;
      for (const item of order.items) {
        const prod = productById.get(item.id);
        const pStat = getProductStat(item.id, prod?.name || item.name);
        pStat.returnedUnits += item.qty;
      }
      if (cStat) {
        cStat.returnedOrders++;
        cStat.returnShippingLoss += order.shipping;
      }
    } else if (order.status === "Return requested") {
      returnRequestedOrders++;
    } else if (order.status === "Cancelled") {
      cancelledOrders++;
    } else {
      pipelineOrders++;
      pipelineRevenue += Math.max(0, order.subtotal - order.discount);
      for (const item of order.items) {
        const prod = productById.get(item.id);
        if (prod?.source_cost !== null && prod?.source_cost !== undefined) {
          pipelineCost += prod.source_cost * item.qty;
        }
      }
    }
  }

  const netRevenue = Math.max(0, grossSales - discountsGiven);
  const grossProfit = netRevenue - knownCostTotal;
  const netProfit = grossProfit - returnShippingLoss;
  const marginPercent =
    netRevenue > 0 ? Number(((netProfit / netRevenue) * 100).toFixed(1)) : 0;

  const topProducts: ProductProfitRow[] = [...productStats.values()]
    .map((row) => {
      const prod = productById.get(row.id);
      const unitCost = prod?.source_cost ?? null;
      const estimatedProfit = row.grossRevenue - row.totalCost;
      const itemMargin =
        row.grossRevenue > 0 && row.hasCost
          ? Number(((estimatedProfit / row.grossRevenue) * 100).toFixed(1))
          : null;
      return {
        id: row.id,
        name: prod?.name || row.name,
        category: prod?.category || "",
        unitsSold: row.unitsSold,
        returnedUnits: row.returnedUnits,
        grossRevenue: row.grossRevenue,
        unitCost,
        totalCost: row.totalCost,
        estimatedProfit,
        marginPercent: itemMargin,
        price: prod?.price ?? 0,
        stock: prod?.stock ?? 0,
        marginFlagged: Boolean(prod?.marginAlert?.flagged),
      };
    })
    .sort(
      (a, b) =>
        b.unitsSold - a.unitsSold || b.grossRevenue - a.grossRevenue,
    )
    .slice(0, 15);

  const couponByCode = new Map(store.coupons.map((c) => [c.code, c]));
  const couponRoi: CouponRoiRow[] = [...couponStats.values()]
    .map((row) => {
      const def = couponByCode.get(row.code);
      const couponNetRevenue = row.grossSales - row.discountGiven;
      const couponNetProfit =
        couponNetRevenue - row.costOfGoods - row.returnShippingLoss;
      const roiPercent =
        row.discountGiven > 0
          ? Number(((couponNetProfit / row.discountGiven) * 100).toFixed(1))
          : null;
      return {
        code: row.code,
        percent: def?.percent ?? 0,
        active: def?.active ?? false,
        ordersCount: row.ordersCount,
        deliveredOrders: row.deliveredOrders,
        returnedOrders: row.returnedOrders,
        grossSales: row.grossSales,
        discountGiven: row.discountGiven,
        costOfGoods: row.costOfGoods,
        netProfit: couponNetProfit,
        roiPercent,
      };
    })
    .sort(
      (a, b) => b.grossSales - a.grossSales || b.ordersCount - a.ordersCount,
    );

  const flaggedMarginProducts = store.products
    .filter((p) => p.marginAlert?.flagged)
    .map((p) => ({
      id: p.id,
      name: p.name,
      category: p.category,
      price: p.price,
      sourceCost: p.source_cost ?? null,
      marginAlert: p.marginAlert!,
    }));

  return {
    version: store.version,
    windowDays: days ?? null,
    summary: {
      deliveredOrders,
      returnedOrders,
      returnRequestedOrders,
      cancelledOrders,
      pipelineOrders,
      unitsSold,
      grossSales,
      discountsGiven,
      netRevenue,
      shippingCollected,
      totalCollected,
      knownCostTotal,
      missingCostUnits,
      grossProfit,
      returnShippingLoss,
      returnedRevenueLost,
      netProfit,
      marginPercent,
      pipelineRevenue,
      estimatedPipelineProfit: pipelineRevenue - pipelineCost,
    },
    topProducts,
    couponRoi,
    marginHealth: {
      flaggedCount: flaggedMarginProducts.length,
      flaggedProducts: flaggedMarginProducts,
    },
  };
}
