import type { Store } from "../database/store.types";
import type { Product } from "../features/catalog/product.schema";
import { deliveredSales } from "../features/orders/orders.service";

export const HOME_SECTION_KEYS = [
  "hotDeals",
  "featured",
  "newArrivals",
  "bestSellers",
] as const;

export type HomeSectionKey = (typeof HOME_SECTION_KEYS)[number];
export type PlacementKey = "hotDeal" | "featured" | "newArrival" | "bestSeller";

const SECTION_META: Record<
  HomeSectionKey,
  { key: HomeSectionKey; route: string; titleEn: string; titleBn: string }
> = {
  hotDeals: {
    key: "hotDeals",
    route: "offers",
    titleEn: "Hot deals",
    titleBn: "বিশেষ অফার",
  },
  featured: {
    key: "featured",
    route: "featured",
    titleEn: "Featured products",
    titleBn: "বিশেষ পণ্য",
  },
  newArrivals: {
    key: "newArrivals",
    route: "new",
    titleEn: "New arrivals",
    titleBn: "নতুন পণ্য",
  },
  bestSellers: {
    key: "bestSellers",
    route: "best",
    titleEn: "Best sellers",
    titleBn: "জনপ্রিয় পণ্য",
  },
};

export interface HomeProduct {
  id: string;
  name: string;
  category: string;
  brand: string;
  image: string;
  price: number;
  original: number;
  discountPercent: number;
  saveAmount: number;
  stock: number;
  inStock: boolean;
  hasOptions: boolean;
  soldCount: number;
  rating: number;
  reviewCount: number;
  createdAt?: number;
  placements: Record<PlacementKey, boolean>;
}

interface RankedProduct {
  item: HomeProduct;
  idx: number;
}

const discountPercentOf = (p: Product) =>
  p.original > p.price ? Math.round(100 - (100 * p.price) / p.original) : 0;

function buildReviewStats(store: Readonly<Store>) {
  const stats = new Map<string, { sum: number; count: number }>();
  for (const review of store.reviews) {
    if (!review.approved) continue;
    const prev = stats.get(review.product) ?? { sum: 0, count: 0 };
    prev.sum += review.rating;
    prev.count += 1;
    stats.set(review.product, prev);
  }
  return stats;
}

function toHomeProduct(
  p: Product,
  sales: Record<string, number>,
  reviewStats: Map<string, { sum: number; count: number }>,
): HomeProduct {
  const discountPercent = discountPercentOf(p);
  const saveAmount = discountPercent > 0 ? p.original - p.price : 0;
  const rev = reviewStats.get(p.id);
  const reviewCount = rev?.count ?? 0;
  const rating = reviewCount > 0 ? Number((rev!.sum / reviewCount).toFixed(1)) : 0;

  return {
    id: p.id,
    name: p.name,
    category: p.category,
    brand: p.brand?.trim() || "",
    image: p.image,
    price: p.price,
    original: p.original,
    discountPercent,
    saveAmount,
    stock: p.stock,
    inStock: p.stock > 0,
    hasOptions: Boolean(p.options?.length || p.variants?.trim()),
    soldCount: sales[p.id] || 0,
    rating,
    reviewCount,
    ...(p.createdAt !== undefined ? { createdAt: p.createdAt } : {}),
    placements: {
      hotDeal: Boolean(p.hotDeal),
      featured: Boolean(p.featured),
      newArrival: Boolean(p.newArrival),
      bestSeller: Boolean(p.bestSeller),
    },
  };
}

function sortHotDeals(a: RankedProduct, b: RankedProduct) {
  return (
    Number(b.item.inStock) - Number(a.item.inStock) ||
    b.item.discountPercent - a.item.discountPercent ||
    b.item.saveAmount - a.item.saveAmount ||
    a.idx - b.idx
  );
}

function sortFeatured(a: RankedProduct, b: RankedProduct) {
  return (
    Number(b.item.inStock) - Number(a.item.inStock) ||
    b.item.rating - a.item.rating ||
    b.item.reviewCount - a.item.reviewCount ||
    b.item.soldCount - a.item.soldCount ||
    a.idx - b.idx
  );
}

function sortNewArrivals(a: RankedProduct, b: RankedProduct) {
  const aTime = a.item.createdAt ?? 0;
  const bTime = b.item.createdAt ?? 0;
  if (aTime !== bTime) return bTime - aTime;
  return a.idx - b.idx;
}

function sortBestSellers(a: RankedProduct, b: RankedProduct) {
  return (
    b.item.soldCount - a.item.soldCount ||
    Number(b.item.inStock) - Number(a.item.inStock) ||
    b.item.rating - a.item.rating ||
    b.item.reviewCount - a.item.reviewCount ||
    a.idx - b.idx
  );
}

function pickSection(
  key: HomeSectionKey,
  ranked: RankedProduct[],
  limit: number,
  usedIds: Set<string>,
  dedupe: boolean,
) {
  let manual: RankedProduct[] = [];
  let primaryAuto: RankedProduct[] = [];
  let sorter: (a: RankedProduct, b: RankedProduct) => number;

  switch (key) {
    case "hotDeals":
      sorter = sortHotDeals;
      manual = ranked.filter((r) => r.item.placements.hotDeal).sort(sorter);
      primaryAuto = ranked.filter((r) => r.item.discountPercent > 0).sort(sorter);
      break;
    case "featured":
      sorter = sortFeatured;
      manual = ranked.filter((r) => r.item.placements.featured).sort(sorter);
      primaryAuto = ranked.filter((r) => r.item.inStock).sort(sorter);
      break;
    case "newArrivals":
      sorter = sortNewArrivals;
      manual = ranked.filter((r) => r.item.placements.newArrival).sort(sorter);
      primaryAuto = ranked.filter((r) => r.item.inStock).sort(sorter);
      break;
    case "bestSellers":
      sorter = sortBestSellers;
      manual = ranked.filter((r) => r.item.placements.bestSeller).sort(sorter);
      primaryAuto = ranked.filter((r) => r.item.soldCount > 0).sort(sorter);
      break;
  }

  const allFallback = [...ranked].sort(sorter);
  const selected: HomeProduct[] = [];
  const localIds = new Set<string>();

  const pushUnique = (candidate: HomeProduct, respectUsed: boolean) => {
    if (selected.length >= limit) return;
    if (localIds.has(candidate.id)) return;
    if (respectUsed && dedupe && usedIds.has(candidate.id)) return;
    localIds.add(candidate.id);
    selected.push(candidate);
  };

  // 1. Manual pinned items first (skipping ones already shown in earlier sections to avoid duplicates).
  for (const r of manual) pushUnique(r.item, true);
  // 2. Auto-fill from section-specific pool, skipping products used in earlier sections.
  for (const r of primaryAuto) pushUnique(r.item, true);
  // 3. Auto-fill remaining slots from full active catalog, still keeping home sections unique.
  for (const r of allFallback) pushUnique(r.item, true);
  // 4. Last-resort fallback only if catalog is too small to fill without duplicates.
  if (selected.length < limit) {
    for (const r of manual) pushUnique(r.item, false);
    for (const r of allFallback) pushUnique(r.item, false);
  }

  if (dedupe) {
    for (const item of selected) usedIds.add(item.id);
  }

  return selected;
}

export function homeView(
  store: Readonly<Store>,
  options: { limit?: number; section?: string } = {},
) {
  const limit = Math.min(Math.max(Number(options.limit) || 5, 1), 100);
  const sales = deliveredSales(store.orders, store.sampleSales);
  const reviewStats = buildReviewStats(store);
  const activeProducts = store.products.filter((p) => p.active);

  const ranked: RankedProduct[] = activeProducts.map((p, idx) => ({
    item: toHomeProduct(p, sales, reviewStats),
    idx,
  }));

  const byId = new Map(ranked.map((r) => [r.item.id, r.item]));

  // If a single section is requested (e.g. "View all"), return full sorted list without cross-section dedupe.
  if (
    options.section &&
    (HOME_SECTION_KEYS as readonly string[]).includes(options.section)
  ) {
    const key = options.section as HomeSectionKey;
    const items = pickSection(
      key,
      ranked,
      options.limit ? limit : activeProducts.length,
      new Set(),
      false,
    );
    return {
      version: store.version,
      section: {
        ...SECTION_META[key],
        total: activeProducts.length,
        items,
      },
    };
  }

  const usedIds = new Set<string>();
  const sections = {
    hotDeals: {
      ...SECTION_META.hotDeals,
      total: activeProducts.filter(
        (p) => p.hotDeal || discountPercentOf(p) > 0,
      ).length,
      manualCount: activeProducts.filter((p) => p.hotDeal).length,
      items: pickSection("hotDeals", ranked, limit, usedIds, true),
    },
    featured: {
      ...SECTION_META.featured,
      total: activeProducts.filter((p) => p.featured).length,
      manualCount: activeProducts.filter((p) => p.featured).length,
      items: pickSection("featured", ranked, limit, usedIds, true),
    },
    newArrivals: {
      ...SECTION_META.newArrivals,
      total: activeProducts.length,
      manualCount: activeProducts.filter((p) => p.newArrival).length,
      items: pickSection("newArrivals", ranked, limit, usedIds, true),
    },
    bestSellers: {
      ...SECTION_META.bestSellers,
      total: activeProducts.filter((p) => p.bestSeller || (sales[p.id] || 0) > 0)
        .length,
      manualCount: activeProducts.filter((p) => p.bestSeller).length,
      items: pickSection("bestSellers", ranked, limit, usedIds, true),
    },
  };

  const s = store.settings;
  const makeBanner = (
    id: string,
    image: string,
    title: string,
    caption: string,
    productId: string,
  ) => {
    const linked = byId.get(productId);
    return {
      id,
      image,
      title,
      caption,
      productId,
      productAvailable: Boolean(linked),
      price: linked?.price,
      discountPercent: linked?.discountPercent ?? 0,
    };
  };

  const banners = [
    makeBanner("hero", s.heroImage, s.headline, s.subtitle, s.heroProduct),
    makeBanner("watch", s.watchImage, s.watchTitle, s.watchCaption, s.watchProduct),
    makeBanner("buds", s.budsImage, s.budsTitle, s.budsCaption, s.budsProduct),
  ];

  const categories = store.categories
    .map((c) => {
      const matching = activeProducts.filter((p) => p.category === c.name);
      const inStock = matching.filter((p) => p.stock > 0);
      const cover = inStock[0] || matching[0];
      return {
        id: c.id,
        name: c.name,
        image: cover?.image || "",
        productCount: matching.length,
        inStockCount: inStock.length,
      };
    })
    .sort((a, b) => b.productCount - a.productCount || a.name.localeCompare(b.name));

  const quickLinks = [
    { key: "offers", count: sections.hotDeals.total },
    { key: "new", count: activeProducts.length },
    { key: "best", count: sections.bestSellers.total },
    { key: "all", count: activeProducts.length },
    { key: "track", count: 0 },
  ];

  return {
    version: store.version,
    limit,
    deduplicated: true,
    autoFilled: true,
    banners,
    quickLinks,
    categories,
    sections,
    counts: {
      totalProducts: activeProducts.length,
      inStockProducts: activeProducts.filter((p) => p.stock > 0).length,
      offers: sections.hotDeals.total,
      featured: sections.featured.total,
      newArrivals: activeProducts.length,
      bestSellers: sections.bestSellers.total,
    },
  };
}
