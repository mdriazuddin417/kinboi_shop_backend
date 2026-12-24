import {
  BadRequestException,
  Inject,
  Injectable,
  Logger,
  type OnModuleDestroy,
} from "@nestjs/common";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { ActionBody } from "../../common/validation";
import { StoreRepository } from "../../database/store.repository";
import type { Store } from "../../database/store.types";
import { saveCatalogEntry } from "../catalog/catalog.service";
import { reconcileUploads, type Upload } from "../catalog/media";
import { copySupplierMedia, hasCloudinaryConfig } from "./media-importer";
import {
  applyMarginGuardToProduct,
  getMarginGuardConfig,
  type MarginGuardOutcome,
} from "./margin-guard";
import {
  LoginError,
  SourceSession,
  categoryPage,
  hasResellKoriConfig,
  productPage,
  sourceUrl,
  trendPage,
  type Preview,
} from "./source";

const MAX_IMPORT_LIMIT = 500;
const MAX_CATEGORY_PAGES = 40;
const PREVIEW_CONCURRENCY = 8;

function readBudgetMs(envKey: string, fallbackMs: number) {
  const raw = Number(process.env[envKey]);
  return Number.isFinite(raw) && raw >= 5_000 ? raw : fallbackMs;
}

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
  input: z.string().trim().min(1).max(100000),
  limit: z.number().int().min(1).max(MAX_IMPORT_LIMIT).default(20),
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

type CommitItemInput = z.infer<typeof commitItemSchema>;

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
  pendingUrls?: string[];
  pendingCommitItems?: CommitItemInput[];
  skippedDuplicates?: number;
  items: ImportItem[];
  errors: string[];
}

function normalizeTitle(text: string) {
  return text.toLowerCase().replace(/\s+/g, " ").trim();
}

function canonicalUrl(url: string) {
  return url.replace(/\/+$/, "").toLowerCase();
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

function buildExistingUrlSet(store: Readonly<Store>): Set<string> {
  const urls = new Set<string>();
  for (const product of store.products) {
    if (product.source_item) {
      urls.add(canonicalUrl(product.source_item));
    }
  }
  return urls;
}

function findDuplicate(
  store: Readonly<Store>,
  url: string,
  sku: string,
  name: string,
): string | null {
  const cleanUrl = canonicalUrl(url);
  const cleanSku = sku.trim().toLowerCase();
  const cleanName = normalizeTitle(name);
  for (const product of store.products) {
    if (
      product.source_item &&
      canonicalUrl(product.source_item) === cleanUrl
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
  const pendingCount = job.pendingUrls?.length ?? 0;
  const itemDuplicates = items.filter((i) => i.status === "duplicate").length;
  return {
    total: items.length + pendingCount,
    processed: items.filter((i) => i.status !== "ready" || Boolean(i.preview))
      .length,
    imported: items.filter((i) => i.status === "imported").length,
    duplicates: itemDuplicates + (job.skippedDuplicates ?? 0),
    failed: items.filter((i) => i.status === "error").length,
  };
}

function sanitizeJobForClient(job: ImportJob) {
  const { pendingUrls: _u, pendingCommitItems: _c, ...rest } = job;
  return { ...rest, id: job._id };
}

function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}

@Injectable()
export class ImportService implements OnModuleDestroy {
  private readonly logger = new Logger(ImportService.name);
  private readonly session = new SourceSession();
  private readonly activeJobs = new Set<string>();
  private readonly workers = new Set<Promise<void>>();

  constructor(
    @Inject(StoreRepository) private readonly repository: StoreRepository,
  ) {}

  private get jobs() {
    return this.repository.db.collection<ImportJob>("import_jobs");
  }

  async onModuleDestroy() {
    if (this.workers.size) {
      await Promise.allSettled([...this.workers]);
    }
  }

  private launchBackground(jobId: string, task: () => Promise<void>) {
    if (this.activeJobs.has(jobId)) return;
    this.activeJobs.add(jobId);
    const run = task()
      .catch((err) => {
        this.logger.warn(
          `Background import job ${jobId} failed: ${(err as Error).message}`,
        );
      })
      .finally(() => {
        this.activeJobs.delete(jobId);
        this.workers.delete(run);
      });
    this.workers.add(run);
  }

  async listJobs() {
    const jobs = await this.jobs
      .find({}, { projection: { items: 0, pendingUrls: 0, pendingCommitItems: 0 } })
      .sort({ createdAt: -1 })
      .limit(20)
      .toArray();
    const store = await this.repository.getSnapshot();
    return {
      jobs: jobs.map((j) => ({ ...j, id: j._id })),
      cloudinaryConfigured: hasCloudinaryConfig(),
      resellKoriConfigured: hasResellKoriConfig(),
      importedProductCount: store.products.filter((p) =>
        p.source_item?.startsWith("https://resellkori.com/product/"),
      ).length,
    };
  }

  async getJob(id: string) {
    let job = await this.jobs.findOne({ _id: id });
    if (!job) throw new BadRequestException("Import job not found");

    // Advance stalled preview/commit jobs when polled on serverless deployments.
    if (
      !this.activeJobs.has(id) &&
      Date.now() - job.updatedAt > 4_000
    ) {
      if (job.status === "previewing" && job.pendingUrls?.length) {
        job = await this.advancePreviewJob(job, 12_000);
      } else if (job.status === "importing" && job.pendingCommitItems?.length) {
        job = await this.advanceCommitJob(job, 12_000);
      }
    }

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
    existingUrls: Set<string>,
    skipDuplicates: boolean,
  ): Promise<{ urls: string[]; skippedDuplicates: number; errors: string[] }> {
    const errors: string[] = [];
    const seen = new Set<string>();
    let skippedDuplicates = 0;

    const tryAdd = (rawUrl: string): boolean => {
      if (seen.has(rawUrl)) return false;
      if (skipDuplicates && existingUrls.has(canonicalUrl(rawUrl))) {
        skippedDuplicates++;
        return false;
      }
      seen.add(rawUrl);
      return true;
    };

    if (mode === "single") {
      const normalized = sourceUrl(input, "product");
      tryAdd(normalized);
      return { urls: [...seen], skippedDuplicates, errors };
    }

    if (mode === "bulk") {
      const lines = input
        .split(/[\r\n,]+/)
        .map((l) => l.trim())
        .filter(Boolean);
      let hadValidUrl = false;
      for (const line of lines) {
        if (seen.size >= limit) break;
        try {
          const normalized = sourceUrl(line, "product");
          hadValidUrl = true;
          tryAdd(normalized);
        } catch (err) {
          errors.push(`${line}: ${(err as Error).message}`);
        }
      }
      if (!hadValidUrl) {
        throw new BadRequestException(
          errors[0] || "Paste at least one valid ResellKori product link.",
        );
      }
      return { urls: [...seen], skippedDuplicates, errors };
    }

    const useAccount = hasResellKoriConfig();

    if (mode === "trending") {
      const trendUrl = sourceUrl(input, "trend");
      const $ = await this.session.read(trendUrl, "trend", useAccount);
      const found = trendPage($);
      for (const url of found) {
        if (seen.size >= limit) break;
        tryAdd(url);
      }
      return { urls: [...seen], skippedDuplicates, errors };
    }

    // Category import with pagination — skips already-imported products and keeps
    // paginating until up to `limit` unique new product URLs are collected.
    let nextUrl: string | undefined = sourceUrl(input, "category");
    const visitedPages = new Set<string>();
    let foundAnyOnSite = false;
    while (
      nextUrl &&
      seen.size < limit &&
      visitedPages.size < MAX_CATEGORY_PAGES
    ) {
      if (visitedPages.has(nextUrl)) break;
      visitedPages.add(nextUrl);
      const $ = await this.session.read(nextUrl, "category", useAccount);
      const page = categoryPage($);
      if (page.urls.length) foundAnyOnSite = true;
      for (const url of page.urls) {
        if (seen.size >= limit) break;
        tryAdd(url);
      }
      nextUrl = page.next;
      if (nextUrl && seen.size < limit) await sleep(80);
    }
    if (!foundAnyOnSite) {
      throw new BadRequestException("No product links found in this category.");
    }
    return { urls: [...seen], skippedDuplicates, errors };
  }

  private async fetchOneItem(
    url: string,
    store: Readonly<Store>,
    pricing: ImportPricing,
    options: ImportOptions,
    useAccount: boolean,
  ): Promise<ImportItem> {
    const id = randomUUID();
    try {
      const $ = await this.session.read(url, "product", useAccount);
      const preview = productPage($, useAccount);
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

  private deduplicateBatchResults(
    results: ImportItem[],
    seenBatchSkus: Set<string>,
    seenBatchNames: Set<string>,
    skipDuplicates: boolean,
  ): { uniqueItems: ImportItem[]; batchDuplicates: number } {
    const uniqueItems: ImportItem[] = [];
    let batchDuplicates = 0;

    for (const item of results) {
      if (skipDuplicates && item.status === "duplicate") {
        batchDuplicates++;
        continue;
      }
      if (skipDuplicates && item.preview) {
        const sku = item.preview.sku.trim().toLowerCase();
        const name = normalizeTitle(item.preview.name);
        if ((sku && seenBatchSkus.has(sku)) || (name && seenBatchNames.has(name))) {
          batchDuplicates++;
          continue;
        }
        if (sku) seenBatchSkus.add(sku);
        if (name) seenBatchNames.add(name);
      }
      uniqueItems.push(item);
    }

    return { uniqueItems, batchDuplicates };
  }

  private async advancePreviewJob(
    job: ImportJob,
    budgetMs: number,
  ): Promise<ImportJob> {
    const store = await this.repository.getSnapshot();
    const useAccount = hasResellKoriConfig();
    if (useAccount) {
      try {
        await this.session.ensureLogin();
      } catch (error) {
        job.errors.push((error as Error).message);
        job.status = "failed";
        job.updatedAt = Date.now();
        job.progress = summarizeJob(job);
        await this.jobs.replaceOne({ _id: job._id }, job);
        throw new BadRequestException((error as Error).message);
      }
    }

    const seenBatchSkus = new Set<string>();
    const seenBatchNames = new Set<string>();
    for (const existing of job.items) {
      if (existing.preview?.sku) {
        seenBatchSkus.add(existing.preview.sku.trim().toLowerCase());
      }
      if (existing.preview?.name) {
        seenBatchNames.add(normalizeTitle(existing.preview.name));
      }
    }

    const deadline = Date.now() + budgetMs;
    const queue = [...(job.pendingUrls ?? [])];
    let batchesSinceSave = 0;

    while (queue.length > 0 && Date.now() < deadline) {
      const batch = queue.splice(0, PREVIEW_CONCURRENCY);
      try {
        const results = await Promise.all(
          batch.map((url) =>
            this.fetchOneItem(
              url,
              store,
              job.pricing,
              job.options,
              useAccount,
            ),
          ),
        );
        const { uniqueItems, batchDuplicates } = this.deduplicateBatchResults(
          results,
          seenBatchSkus,
          seenBatchNames,
          job.options.skipDuplicates,
        );
        job.items.push(...uniqueItems);
        job.skippedDuplicates = (job.skippedDuplicates ?? 0) + batchDuplicates;
      } catch (error) {
        job.pendingUrls = queue;
        job.errors.push((error as Error).message);
        job.status = "failed";
        job.updatedAt = Date.now();
        job.progress = summarizeJob(job);
        await this.jobs.replaceOne({ _id: job._id }, job);
        throw new BadRequestException((error as Error).message);
      }
      job.pendingUrls = queue;
      job.updatedAt = Date.now();
      job.progress = summarizeJob(job);
      batchesSinceSave++;
      if (queue.length > 0 && (batchesSinceSave >= 2 || Date.now() >= deadline)) {
        batchesSinceSave = 0;
        await this.jobs.replaceOne({ _id: job._id }, job);
      }
    }

    if (queue.length === 0) {
      job.pendingUrls = undefined;
      job.status = "ready";
    } else {
      job.status = "previewing";
    }
    job.updatedAt = Date.now();
    job.progress = summarizeJob(job);
    await this.jobs.replaceOne({ _id: job._id }, job);
    return job;
  }

  async createPreview(body: ActionBody) {
    const parsed = previewRequestSchema.parse(body);
    const store = await this.repository.getSnapshot();
    const existingUrls = buildExistingUrlSet(store);

    let urls: string[];
    let skippedDuplicates: number;
    let errors: string[];
    try {
      ({ urls, skippedDuplicates, errors } = await this.collectUrls(
        parsed.mode,
        parsed.input,
        parsed.limit,
        existingUrls,
        parsed.options.skipDuplicates,
      ));
    } catch (error) {
      throw new BadRequestException((error as Error).message);
    }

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
      status: urls.length ? "previewing" : "ready",
      progress: {
        total: urls.length,
        processed: 0,
        imported: 0,
        duplicates: skippedDuplicates,
        failed: 0,
      },
      pendingUrls: urls.length ? urls : undefined,
      skippedDuplicates,
      items: [],
      errors,
    };

    const useAccount = hasResellKoriConfig();
    if (useAccount && urls.length) {
      try {
        await this.session.ensureLogin();
      } catch (error) {
        throw new BadRequestException((error as Error).message);
      }
    }

    await this.jobs.insertOne(job);

    if (!urls.length) {
      if (skippedDuplicates > 0) {
        job.errors.push(
          `All ${skippedDuplicates} matching products are already imported in your store.`,
        );
        await this.jobs.replaceOne({ _id: job._id }, job);
      }
      return sanitizeJobForClient(job);
    }

    const budgetMs = readBudgetMs("IMPORT_PREVIEW_TIMEOUT_MS", 8_000);
    await this.advancePreviewJob(job, budgetMs);

    // If 200+ items exceeded the initial HTTP window, continue remaining batches
    // asynchronously in the background so the client gets an immediate response
    // without triggering a 502 Bad Gateway timeout.
    if (job.status === "previewing" && job.pendingUrls?.length) {
      const jobId = job._id;
      this.launchBackground(jobId, async () => {
        while (true) {
          const latest = await this.jobs.findOne({ _id: jobId });
          if (!latest || latest.status !== "previewing" || !latest.pendingUrls?.length) {
            break;
          }
          const updated = await this.advancePreviewJob(latest, 30_000);
          if (updated.status !== "previewing" || !updated.pendingUrls?.length) {
            break;
          }
        }
      });
    }

    return sanitizeJobForClient(job);
  }

  private async commitOneItem(
    job: ImportJob,
    edited: CommitItemInput,
    effectiveOptions: ImportOptions,
  ) {
    const jobItem = job.items.find((i) => i.id === edited.id);
    if (!jobItem || jobItem.status === "imported") return;
    if (!jobItem.preview) {
      jobItem.status = "error";
      jobItem.error = "Missing preview data. Retry fetching this item.";
      return;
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
      return;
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
  }

  private async advanceCommitJob(
    job: ImportJob,
    budgetMs: number,
  ): Promise<ImportJob> {
    const deadline = Date.now() + budgetMs;
    const queue = [...(job.pendingCommitItems ?? [])];
    const commitConcurrency = 3;

    while (queue.length > 0 && Date.now() < deadline) {
      const batch = queue.splice(0, commitConcurrency);
      await Promise.all(
        batch.map((edited) =>
          this.commitOneItem(job, edited, job.options),
        ),
      );
      job.pendingCommitItems = queue;
      job.progress = summarizeJob(job);
      job.updatedAt = Date.now();
      await this.jobs.replaceOne({ _id: job._id }, job);
    }

    if (queue.length === 0) {
      job.pendingCommitItems = undefined;
      job.status = "completed";
    } else {
      job.status = "importing";
    }
    job.progress = summarizeJob(job);
    job.updatedAt = Date.now();
    await this.jobs.replaceOne({ _id: job._id }, job);
    return job;
  }

  async commit(body: ActionBody) {
    const schema = z.object({
      jobId: z.string().min(1),
      items: z.array(commitItemSchema).min(1).max(MAX_IMPORT_LIMIT),
      options: optionsSchema.optional(),
    });
    const parsed = schema.parse(body);
    if (this.activeJobs.has(parsed.jobId)) {
      throw new BadRequestException(
        "This import job is already processing. Please wait for it to finish.",
      );
    }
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
    job.pendingCommitItems = [...parsed.items];
    job.updatedAt = Date.now();
    await this.jobs.replaceOne({ _id: job._id }, job);

    // Media downloads + Cloudinary uploads for multiple products can easily exceed
    // 10-30s proxy timeouts. Hand off immediately to background processing when
    // uploading media for 3+ items, or use a strict short budget otherwise.
    const immediateBackground =
      effectiveOptions.uploadMedia && parsed.items.length > 2;

    if (!immediateBackground) {
      const budgetMs = readBudgetMs("IMPORT_COMMIT_TIMEOUT_MS", 7_000);
      await this.advanceCommitJob(job, budgetMs);
    }

    if (job.status === "importing" && job.pendingCommitItems?.length) {
      const jobId = job._id;
      this.launchBackground(jobId, async () => {
        while (true) {
          const latest = await this.jobs.findOne({ _id: jobId });
          if (
            !latest ||
            latest.status !== "importing" ||
            !latest.pendingCommitItems?.length
          ) {
            break;
          }
          const updated = await this.advanceCommitJob(latest, 30_000);
          if (
            updated.status !== "importing" ||
            !updated.pendingCommitItems?.length
          ) {
            break;
          }
        }
      });
    }

    return sanitizeJobForClient(job);
  }

  async retryFailed(body: ActionBody) {
    const { jobId } = z.object({ jobId: z.string().min(1) }).parse(body);
    const job = await this.jobs.findOne({ _id: jobId });
    if (!job) throw new BadRequestException("Import job not found");
    const failed = job.items.filter((i) => i.status === "error");
    if (!failed.length) return sanitizeJobForClient(job);

    const store = await this.repository.getSnapshot();
    const useAccount = hasResellKoriConfig();
    if (useAccount) {
      try {
        await this.session.ensureLogin();
      } catch (error) {
        throw new BadRequestException((error as Error).message);
      }
    }

    const retryConcurrency = 6;
    for (let i = 0; i < failed.length; i += retryConcurrency) {
      const batch = failed.slice(i, i + retryConcurrency);
      await Promise.all(
        batch.map(async (item) => {
          const fresh = await this.fetchOneItem(
            item.url,
            store,
            job.pricing,
            job.options,
            useAccount,
          );
          fresh.id = item.id;
          Object.assign(item, fresh);
        }),
      );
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
      autoReprice: z.boolean().optional(),
      minMarginPercent: z.number().finite().min(0).max(95).optional(),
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

    const useAccount = hasResellKoriConfig();
    if (useAccount) {
      try {
        await this.session.ensureLogin();
      } catch (error) {
        throw new BadRequestException((error as Error).message);
      }
    }
    const changes: {
      id: string;
      name: string;
      oldCost: number | null;
      newCost: number | null;
      oldAvailable: boolean | null;
      newAvailable: boolean | null;
      stockUpdated: boolean;
      oldPrice?: number;
      newPrice?: number;
      priceUpdated?: boolean;
      marginFlagged?: boolean;
      marginPercent?: number;
    }[] = [];
    const errors: { id: string; name: string; error: string }[] = [];

    for (const product of targets.slice(0, 20)) {
      try {
        const $ = await this.session.read(
          product.source_item!,
          "product",
          useAccount,
        );
        const preview = productPage($, useAccount);
        const oldCost = product.source_cost ?? null;
        const oldAvailable = product.source_available ?? null;
        const changed =
          oldCost !== preview.cost || oldAvailable !== preview.available;

        let stockUpdated = false;
        let marginOutcome: MarginGuardOutcome | null = null;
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

          const cfg = getMarginGuardConfig(store.settings);
          const threshold =
            parsed.minMarginPercent !== undefined
              ? parsed.minMarginPercent
              : cfg.minMarginPercent;
          const mode =
            parsed.autoReprice !== undefined
              ? parsed.autoReprice
                ? "auto_reprice"
                : "flag"
              : cfg.mode;
          marginOutcome = applyMarginGuardToProduct(target, threshold, mode);
        });

        const marginAlerted = Boolean(
          marginOutcome &&
            ((marginOutcome as MarginGuardOutcome).flagged ||
              (marginOutcome as MarginGuardOutcome).repriced),
        );
        if (changed || stockUpdated || marginAlerted) {
          const mo = marginOutcome as MarginGuardOutcome | null;
          changes.push({
            id: product.id,
            name: product.name,
            oldCost,
            newCost: preview.cost,
            oldAvailable,
            newAvailable: preview.available,
            stockUpdated,
            ...(mo
              ? {
                  oldPrice: mo.oldPrice,
                  newPrice: mo.newPrice,
                  priceUpdated: mo.repriced,
                  marginFlagged: mo.flagged,
                  marginPercent: mo.currentMarginPercent,
                }
              : {}),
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
