import { BadRequestException, Inject, Injectable } from "@nestjs/common";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { ActionBody } from "../../common/validation";
import { StoreRepository } from "../../database/store.repository";
import type { Store } from "../../database/store.types";
import { saveCatalogEntry } from "../catalog/catalog.service";
import { reconcileUploads, type Upload } from "../catalog/media";
import { copySupplierMedia, hasCloudinaryConfig } from "./media-importer";
import {
    LoginError,
    SourceSession,
    categoryPage,
    productPage,
    sourceUrl,
    trendPage,
    type Preview,
} from "./source";

const pricingRuleSchema = z.object({
  type: z.enum(["percentage", "fixed", "manual"]),
  value: z.number().finite().min(0).max(1000000),
});

const pricingSchema = pricingRuleSchema.extend({
  categoryRules: z.record(z.string(), pricingRuleSchema).optional(),
});

const optionsSchema = z.object({
  uploadMedia: z.boolean().default(true),
  multipleImages: z.boolean().default(true),
  importVideos: z.boolean().default(true),
  createCategory: z.boolean().default(true),
  skipDuplicates: z.boolean().default(true),
  saveAsDraft: z.boolean().default(false),
  markFeatured: z.boolean().default(false),
});

const previewRequestSchema = z.object({
  mode: z.enum(["single", "bulk", "category", "trending"]),
  input: z.string().trim().min(1).max(30000),
  limit: z.number().int().min(1).max(100).default(20),
  pricing: pricingSchema,
  options: optionsSchema,
});

const commitItemSchema = z.object({
  id: z.string().min(1),
  name: z.string().trim().min(1).max(180),
  category: z.string().trim().min(1).max(180),
  brand: z.string().trim().max(180).optional(),
  description: z.string().trim().min(1).max(2000),
  details: z.string().trim().max(6000).optional(),
  price: z.number().int().min(1).max(10000000),
  original: z.number().int().min(0).max(10000000).default(0),
  stock: z.number().int().min(0).max(99999).default(0),
  options: z
    .array(
      z.object({
        attributes: z
          .array(
            z.object({
              name: z.string().trim().min(1).max(40),
              value: z.string().trim().min(1).max(40),
            }),
          )
          .min(1)
          .max(8)
          .optional(),
        kind: z.string().default(""),
        color: z.string().default(""),
        size: z.string().default(""),
        stock: z.number().int().min(0).max(99999),
        image: z.string().default(""),
      }),
    )
    .max(100)
    .optional(),
});

export type ImportPricing = z.infer<typeof pricingSchema>;
export type ImportOptions = z.infer<typeof optionsSchema>;

export interface ImportItem {
  id: string;
  url: string;
  status: "ready" | "duplicate" | "out_of_stock" | "error" | "imported";
  error?: string;
  duplicateReason?: string;
  selected: boolean;
  preview?: Preview;
  buyPrice: number | null;
  sellPrice: number | null;
  originalPrice: number;
  importedProductId?: string;
  copiedMediaCount?: number;
}

export interface ImportJob {
  _id: string;
  createdAt: number;
  updatedAt: number;
  mode: "single" | "bulk" | "category" | "trending";
  input: string;
  limit: number;
  pricing: ImportPricing;
  options: ImportOptions;
  status: "previewing" | "ready" | "importing" | "completed" | "failed";
  progress: {
    total: number;
    processed: number;
    imported: number;
    duplicates: number;
    failed: number;
  };
  items: ImportItem[];
  errors: string[];
}

function normalizeTitle(text: string) {
  return text.toLowerCase().replace(/\s+/g, " ").trim();
}

function calculateSellPrice(
  buyPrice: number | null,
  category: string,
  pricing: ImportPricing,
): number | null {
  if (buyPrice === null || buyPrice <= 0) return null;
  let rule = { type: pricing.type, value: pricing.value };
  if (pricing.categoryRules) {
    const matchKey = Object.keys(pricing.categoryRules).find(
      (k) => k.toLowerCase() === category.toLowerCase(),
    );
    if (matchKey) rule = pricing.categoryRules[matchKey];
  }
  if (rule.type === "manual") return Math.ceil(buyPrice);
  if (rule.type === "fixed") return Math.ceil(buyPrice + rule.value);
  return Math.ceil(buyPrice * (1 + rule.value / 100));
}

function findDuplicate(
  store: Readonly<Store>,
  url: string,
  sku: string,
  name: string,
): string | null {
  const cleanUrl = url.replace(/\/+$/, "").toLowerCase();
  const cleanSku = sku.trim().toLowerCase();
  const cleanName = normalizeTitle(name);
  for (const product of store.products) {
    if (
      product.source_item &&
      product.source_item.replace(/\/+$/, "").toLowerCase() === cleanUrl
    ) {
      return "Already imported (same supplier link)";
    }
    if (cleanSku && product.source_sku?.toLowerCase() === cleanSku) {
      return "Already exists (same SKU)";
    }
    if (cleanName && normalizeTitle(product.name) === cleanName) {
      return "Already exists (same title)";
    }
  }
  return null;
}

function summarizeJob(job: ImportJob) {
  const { items } = job;
  return {
    total: items.length,
    processed: items.filter((i) => i.status !== "ready" || Boolean(i.preview))
      .length,
    imported: items.filter((i) => i.status === "imported").length,
    duplicates: items.filter((i) => i.status === "duplicate").length,
    failed: items.filter((i) => i.status === "error").length,
  };
}

function sanitizeJobForClient(job: ImportJob) {
  return { ...job, id: job._id };
}

function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}

@Injectable()
export class ImportService {
  private readonly session = new SourceSession();

  constructor(
    @Inject(StoreRepository) private readonly repository: StoreRepository,
  ) {}

  private get jobs() {
    return this.repository.db.collection<ImportJob>("import_jobs");
  }

  async listJobs() {
    const jobs = await this.jobs
      .find({}, { projection: { items: 0 } })
      .sort({ createdAt: -1 })
      .limit(20)
      .toArray();
    const store = await this.repository.getSnapshot();
    return {
      jobs: jobs.map((j) => ({ ...j, id: j._id })),
      cloudinaryConfigured: hasCloudinaryConfig(),
      resellKoriConfigured: Boolean(
        process.env.RESELLKORI_PHONE && process.env.RESELLKORI_PASSWORD,
      ),
      importedProductCount: store.products.filter((p) =>
        p.source_item?.startsWith("https://resellkori.com/product/"),
      ).length,
    };
  }

  async getJob(id: string) {
    const job = await this.jobs.findOne({ _id: id });
    if (!job) throw new BadRequestException("Import job not found");
    return sanitizeJobForClient(job);
  }

  async deleteJob(id: string) {
    await this.jobs.deleteOne({ _id: id });
    return { ok: true };
  }

  private async collectUrls(
    mode: "single" | "bulk" | "category" | "trending",
    input: string,
    limit: number,
  ): Promise<{ urls: string[]; errors: string[] }> {
    const errors: string[] = [];
    const seen = new Set<string>();

    if (mode === "single") {
      seen.add(sourceUrl(input, "product"));
      return { urls: [...seen], errors };
    }

    if (mode === "bulk") {
      const lines = input
        .split(/[\r\n,]+/)
        .map((l) => l.trim())
        .filter(Boolean);
      for (const line of lines) {
        if (seen.size >= limit) break;
        try {
          seen.add(sourceUrl(line, "product"));
        } catch (err) {
          errors.push(`${line}: ${(err as Error).message}`);
        }
      }
      if (!seen.size) {
        throw new BadRequestException(
          errors[0] || "Paste at least one valid ResellKori product link.",
        );
      }
      return { urls: [...seen], errors };
    }

    if (mode === "trending") {
      const trendUrl = sourceUrl(input, "trend");
      const $ = await this.session.read(trendUrl, "trend", true);
      const urls = trendPage($).slice(0, limit);
      return { urls, errors };
    }

    // Category import with pagination
    let nextUrl: string | undefined = sourceUrl(input, "category");
    const visitedPages = new Set<string>();
    while (nextUrl && seen.size < limit && visitedPages.size < 10) {
      if (visitedPages.has(nextUrl)) break;
      visitedPages.add(nextUrl);
      const $ = await this.session.read(nextUrl, "category", true);
      const page = categoryPage($);
      for (const url of page.urls) {
        if (seen.size >= limit) break;
        seen.add(url);
      }
      nextUrl = page.next;
      if (nextUrl && seen.size < limit) await sleep(250);
    }
    if (!seen.size) {
      throw new BadRequestException("No product links found in this category.");
    }
    return { urls: [...seen], errors };
  }

  private async fetchOneItem(
    url: string,
    store: Readonly<Store>,
    pricing: ImportPricing,
    options: ImportOptions,
  ): Promise<ImportItem> {
    const id = randomUUID();
    try {
      const $ = await this.session.read(url, "product", true);
      const preview = productPage($, true);
      const duplicateReason = findDuplicate(
        store,
        url,
        preview.sku,
        preview.name,
      );
      const buyPrice = preview.cost;
      const sellPrice =
        calculateSellPrice(buyPrice, preview.category, pricing) ??
        (preview.suggested ? Math.ceil(preview.suggested) : null);
      const originalPrice =
        preview.suggested && sellPrice && preview.suggested > sellPrice
          ? Math.ceil(preview.suggested)
          : 0;
      const outOfStock = preview.available === false || preview.stock === 0;
      const status: ImportItem["status"] = duplicateReason
        ? "duplicate"
        : outOfStock
          ? "out_of_stock"
          : "ready";
      const selected =
        status === "ready" &&
        (!options.skipDuplicates || !duplicateReason) &&
        sellPrice !== null;

      return {
        id,
        url,
        status,
        duplicateReason: duplicateReason || undefined,
        selected,
        preview,
        buyPrice,
        sellPrice,
        originalPrice,
      };
    } catch (error) {
      if (error instanceof LoginError) throw error;
      return {
        id,
        url,
        status: "error",
        error: (error as Error).message,
        selected: false,
        buyPrice: null,
        sellPrice: null,
        originalPrice: 0,
      };
    }
  }

  async createPreview(body: ActionBody) {
    const parsed = previewRequestSchema.parse(body);
    let urls: string[];
    let errors: string[];
    try {
      ({ urls, errors } = await this.collectUrls(
        parsed.mode,
        parsed.input,
        parsed.limit,
      ));
    } catch (error) {
      throw new BadRequestException((error as Error).message);
    }

    const store = await this.repository.getSnapshot();
    const now = Date.now();
    const job: ImportJob = {
      _id: randomUUID(),
      createdAt: now,
      updatedAt: now,
      mode: parsed.mode,
      input: parsed.input.slice(0, 4000),
      limit: parsed.limit,
      pricing: parsed.pricing,
      options: parsed.options,
      status: "previewing",
      progress: {
        total: urls.length,
        processed: 0,
        imported: 0,
        duplicates: 0,
        failed: 0,
      },
      items: [],
      errors,
    };

    try {
      await this.session.ensureLogin();
    } catch (error) {
      throw new BadRequestException((error as Error).message);
    }

    await this.jobs.insertOne(job);

    // Fetch product pages with controlled concurrency (2 at a time).
    const concurrency = 2;
    for (let i = 0; i < urls.length; i += concurrency) {
      const batch = urls.slice(i, i + concurrency);
      try {
        const results = await Promise.all(
          batch.map((url) =>
            this.fetchOneItem(url, store, parsed.pricing, parsed.options),
          ),
        );
        job.items.push(...results);
      } catch (error) {
        job.errors.push((error as Error).message);
        job.status = "failed";
        job.updatedAt = Date.now();
        job.progress = summarizeJob(job);
        await this.jobs.replaceOne({ _id: job._id }, job);
        throw new BadRequestException((error as Error).message);
      }
      job.updatedAt = Date.now();
      job.progress = summarizeJob(job);
      await this.jobs.replaceOne({ _id: job._id }, job);
      if (i + concurrency < urls.length) await sleep(200);
    }

    job.status = "ready";
    job.updatedAt = Date.now();
    job.progress = summarizeJob(job);
    await this.jobs.replaceOne({ _id: job._id }, job);
    return sanitizeJobForClient(job);
  }

  async commit(body: ActionBody) {
    const schema = z.object({
      jobId: z.string().min(1),
      items: z.array(commitItemSchema).min(1).max(100),
      options: optionsSchema.optional(),
    });
    const parsed = schema.parse(body);
    const job = await this.jobs.findOne({ _id: parsed.jobId });
    if (!job) throw new BadRequestException("Import job not found");
    const effectiveOptions = parsed.options ?? job.options;

    if (effectiveOptions.uploadMedia && !hasCloudinaryConfig()) {
      throw new BadRequestException(
        "Cloudinary is not configured on the backend. Uncheck 'Upload images to Cloudinary' or set CLOUDINARY_* env vars.",
      );
    }

    job.status = "importing";
    job.options = effectiveOptions;
    job.updatedAt = Date.now();
    await this.jobs.replaceOne({ _id: job._id }, job);

    for (const edited of parsed.items) {
      const jobItem = job.items.find((i) => i.id === edited.id);
      if (!jobItem || jobItem.status === "imported") continue;
      if (!jobItem.preview) {
        jobItem.status = "error";
        jobItem.error = "Missing preview data. Retry fetching this item.";
        continue;
      }

      // Check duplicate before downloading media.
      const snapshot = await this.repository.getSnapshot();
      const dupReason = findDuplicate(
        snapshot,
        jobItem.url,
        jobItem.preview.sku,
        edited.name,
      );
      if (dupReason) {
        jobItem.status = "duplicate";
        jobItem.duplicateReason = dupReason;
        jobItem.selected = false;
        continue;
      }

      let transferredUploads: Upload[] = [];
      try {
        const optionImages = (edited.options ?? [])
          .map((o) => o.image)
          .filter(Boolean);
        const copied = await copySupplierMedia(
          jobItem.preview.media,
          optionImages,
          effectiveOptions,
        );
        transferredUploads = copied.uploads;

        const normalizedOptions = edited.options?.length
          ? edited.options.map((opt) => ({
              ...opt,
              image: opt.image
                ? copied.optionImageMap.get(opt.image) || ""
                : "",
            }))
          : undefined;

        const productData = {
          name: edited.name,
          category: edited.category,
          ...(edited.brand?.trim() ? { brand: edited.brand.trim() } : {}),
          source_item: jobItem.url,
          ...(jobItem.preview.sku ? { source_sku: jobItem.preview.sku } : {}),
          source_cost: jobItem.buyPrice,
          source_suggested: jobItem.preview.suggested,
          source_available: jobItem.preview.available,
          source_synced_at: Date.now(),
          image: copied.image,
          media: copied.media,
          price: edited.price,
          original: edited.original,
          stock: normalizedOptions?.length
            ? normalizedOptions.reduce((sum, o) => sum + o.stock, 0)
            : edited.stock,
          description: edited.description,
          details: edited.details || "",
          ...(normalizedOptions?.length ? { options: normalizedOptions } : {}),
          variants: "",
          featured: effectiveOptions.markFeatured,
          hotDeal: false,
          newArrival: false,
          bestSeller: false,
          createdAt: Date.now(),
          active: !effectiveOptions.saveAsDraft,
        };

        const savedId = await this.repository.update((store) => {
          const dupInside = findDuplicate(
            store,
            jobItem.url,
            jobItem.preview!.sku,
            edited.name,
          );
          if (dupInside) {
            throw new BadRequestException("DUPLICATE:" + dupInside);
          }
          if (transferredUploads.length) {
            (store.uploads ??= []).push(...transferredUploads);
          }
          saveCatalogEntry(store, {
            group: "products",
            createCategory: effectiveOptions.createCategory,
            data: productData,
          });
          reconcileUploads(store);
          return store.products[0]?.id;
        });

        jobItem.status = "imported";
        jobItem.selected = false;
        jobItem.error = undefined;
        jobItem.importedProductId = savedId;
        jobItem.copiedMediaCount = 1 + copied.media.length;
      } catch (error) {
        // Keep orphaned Cloudinary uploads tracked for automatic cleanup.
        if (transferredUploads.length) {
          await this.repository
            .update((store) => {
              (store.uploads ??= []).push(...transferredUploads);
            })
            .catch(() => undefined);
        }
        const message = (error as Error).message || "Import failed";
        if (message.startsWith("DUPLICATE:")) {
          jobItem.status = "duplicate";
          jobItem.duplicateReason = message.slice("DUPLICATE:".length);
          jobItem.selected = false;
        } else {
          jobItem.status = "error";
          jobItem.error = message;
        }
      }

      job.progress = summarizeJob(job);
      job.updatedAt = Date.now();
      await this.jobs.replaceOne({ _id: job._id }, job);
    }

    job.status = "completed";
    job.progress = summarizeJob(job);
    job.updatedAt = Date.now();
    await this.jobs.replaceOne({ _id: job._id }, job);
    return sanitizeJobForClient(job);
  }

  async retryFailed(body: ActionBody) {
    const { jobId } = z.object({ jobId: z.string().min(1) }).parse(body);
    const job = await this.jobs.findOne({ _id: jobId });
    if (!job) throw new BadRequestException("Import job not found");
    const failed = job.items.filter((i) => i.status === "error");
    if (!failed.length) return sanitizeJobForClient(job);

    const store = await this.repository.getSnapshot();
    await this.session.ensureLogin();

    for (const item of failed) {
      const fresh = await this.fetchOneItem(
        item.url,
        store,
        job.pricing,
        job.options,
      );
      fresh.id = item.id;
      Object.assign(item, fresh);
    }

    job.status = "ready";
    job.progress = summarizeJob(job);
    job.updatedAt = Date.now();
    await this.jobs.replaceOne({ _id: job._id }, job);
    return sanitizeJobForClient(job);
  }

  async syncImported(body: ActionBody) {
    const schema = z.object({
      productId: z.string().optional(),
      applyStockReduction: z.boolean().default(false),
    });
    const parsed = schema.parse(body);
    const snapshot = await this.repository.getSnapshot();
    const targets = snapshot.products.filter((p) => {
      if (parsed.productId && p.id !== parsed.productId) return false;
      return Boolean(
        p.source_item?.startsWith("https://resellkori.com/product/"),
      );
    });
    if (!targets.length) {
      return { checked: 0, changes: [], errors: [] };
    }

    await this.session.ensureLogin();
    const changes: {
      id: string;
      name: string;
      oldCost: number | null;
      newCost: number | null;
      oldAvailable: boolean | null;
      newAvailable: boolean | null;
      stockUpdated: boolean;
    }[] = [];
    const errors: { id: string; name: string; error: string }[] = [];

    for (const product of targets.slice(0, 20)) {
      try {
        const $ = await this.session.read(product.source_item!, "product", true);
        const preview = productPage($, true);
        const oldCost = product.source_cost ?? null;
        const oldAvailable = product.source_available ?? null;
        const changed =
          oldCost !== preview.cost || oldAvailable !== preview.available;

        let stockUpdated = false;
        await this.repository.update((store) => {
          const target = store.products.find((p) => p.id === product.id);
          if (!target) return;
          target.source_cost = preview.cost;
          target.source_suggested = preview.suggested;
          target.source_available = preview.available;
          target.source_synced_at = Date.now();
          if (
            parsed.applyStockReduction &&
            preview.available === false &&
            target.stock > 0
          ) {
            target.stock = 0;
            if (target.options?.length) {
              for (const opt of target.options) opt.stock = 0;
            }
            stockUpdated = true;
          }
        });

        if (changed || stockUpdated) {
          changes.push({
            id: product.id,
            name: product.name,
            oldCost,
            newCost: preview.cost,
            oldAvailable,
            newAvailable: preview.available,
            stockUpdated,
          });
        }
      } catch (err) {
        errors.push({
          id: product.id,
          name: product.name,
          error: (err as Error).message,
        });
      }
      await sleep(200);
    }

    return {
      checked: Math.min(targets.length, 20),
      changes,
      errors,
    };
  }

  async prepareSeoAeo() {
    return this.repository.update((store) => {
      const imported = store.products.filter((product) =>
        product.source_item?.startsWith("https://resellkori.com/product/"),
      );
      for (const product of imported) {
        const title = `${product.name} | Kinboi Shop`.replace(/\s+/g, " ");
        const facts = (product.details || product.description)
          .replace(/\s+/g, " ")
          .trim();
        const meta = `Buy ${product.name} in Bangladesh for ৳${product.price.toLocaleString("en-US")}. ${facts}`
          .replace(/\s+/g, " ")
          .slice(0, 170);
        product.seoTitle = title.slice(0, 70);
        product.seoDescription = meta;
        product.faqs = [
          {
            question: `What is the price of ${product.name}?`,
            answer: `The listed price is ৳${product.price.toLocaleString("en-US")} (BDT).`,
          },
          {
            question: `What is ${product.name}?`,
            answer: `${product.name} is listed in ${product.category}. ${facts}`.slice(0, 600),
          },
        ];
      }
      return {
        updated: imported.length,
        active: imported.filter((product) => product.active).length,
      };
    });
  }
}
