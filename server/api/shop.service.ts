import { BadRequestException, Inject, Injectable } from "@nestjs/common";
import { z } from "zod";
import { MemoryCache } from "../common/memory-cache";
import type { ActionBody } from "../common/validation";
import { StoreRepository } from "../database/store.repository";
import {
  requireAdmin,
  toggle,
  togglePlacement,
} from "../features/admin/admin.service";
import {
  hasMetaCapiConfig,
  sendMetaInitiateCheckoutEvent,
  sendMetaPurchaseEvent,
  type MetaCapiContext,
} from "../features/analytics/meta-capi";
import { buildProfitDashboard } from "../features/analytics/profit.service";
import {
  authenticate,
  currentUser,
  logout,
} from "../features/auth/auth.service";
import {
  deleteCatalogEntry,
  saveCatalogEntry,
} from "../features/catalog/catalog.service";
import {
  cleanUploads,
  due,
  reconcileUploads,
  signUpload,
} from "../features/catalog/media";
import { searchMetaAds } from "../features/competitor/meta-ads";
import { searchCompetitorProducts } from "../features/competitor/web-search";
import { ImportService } from "../features/imports/import.service";
import { runMarginGuardSweep } from "../features/imports/margin-guard";
import {
  changeStatus,
  checkout,
  deleteOrder,
  quote,
  track,
  type Order,
} from "../features/orders/orders.service";
import { notifyNewOrderWhatsApp } from "../features/orders/whatsapp";
import { submitReview } from "../features/reviews/reviews.service";
import { submitTicket } from "../features/support/support.service";
import { homeView } from "./home-view";
import { publicProducts, shopView } from "./shop-view";

interface ActionResult {
  data: unknown;
  sessionCookie?: string | null;
}

const RESPONSE_CACHE_TTL_MS = 30_000;

@Injectable()
export class ShopService {
  private readonly responseCache = new MemoryCache(250);

  constructor(
    @Inject(StoreRepository) private readonly repository: StoreRepository,
    @Inject(ImportService) private readonly imports: ImportService,
  ) {}

  async view(token: string) {
    const { store, cache } = await this.repository.getSnapshotWithCache();
    const user = currentUser(store, token);
    if (!user) {
      const key = "view:public";
      const cached = this.responseCache.get<ReturnType<typeof shopView>>(
        key,
        store.version,
      );
      if (cached) {
        return { cache: "MEMORY" as const, data: cached };
      }
      const data = this.responseCache.set(
        key,
        store.version,
        shopView(store, undefined),
        RESPONSE_CACHE_TTL_MS,
      );
      return { cache, data };
    }
    return {
      cache,
      data: shopView(store, user),
    };
  }

  async home(options: { limit?: number; section?: string } = {}) {
    const { store, cache } = await this.repository.getSnapshotWithCache();
    const key = `home:${options.limit ?? "default"}:${options.section ?? "all"}`;
    const cached = this.responseCache.get<ReturnType<typeof homeView>>(
      key,
      store.version,
    );
    if (cached) {
      return { cache: "MEMORY" as const, data: cached };
    }
    const data = this.responseCache.set(
      key,
      store.version,
      homeView(store, options),
      RESPONSE_CACHE_TTL_MS,
    );
    return { cache, data };
  }

  async products() {
    const { store, cache } = await this.repository.getSnapshotWithCache();
    const key = "products:public";
    const cached = this.responseCache.get<{
      version: number;
      products: ReturnType<typeof publicProducts>;
    }>(key, store.version);
    if (cached) {
      return { cache: "MEMORY" as const, data: cached };
    }
    const data = this.responseCache.set(
      key,
      store.version,
      {
        version: store.version,
        products: publicProducts(store),
      },
      RESPONSE_CACHE_TTL_MS,
    );
    return { cache, data };
  }

  async profitDashboard(token: string, days?: number) {
    const { store, cache } = await this.repository.getSnapshotWithCache();
    requireAdmin(currentUser(store, token));
    const key = `profit:${days ?? "all"}`;
    const cached = this.responseCache.get<
      ReturnType<typeof buildProfitDashboard>
    >(key, store.version);
    if (cached) {
      return { cache: "MEMORY" as const, data: cached };
    }
    const data = this.responseCache.set(
      key,
      store.version,
      buildProfitDashboard(store, { days }),
      RESPONSE_CACHE_TTL_MS,
    );
    return { cache, data };
  }

  async execute(
    body: ActionBody,
    token: string,
    metaCtx: MetaCapiContext = {},
  ): Promise<ActionResult> {
    const { action } = body;
    if (action === "metaAdsSearch") {
      const snapshot = await this.repository.getSnapshot();
      requireAdmin(currentUser(snapshot, token));
      return { data: await searchMetaAds(body) };
    }
    if (action === "competitorWebSearch") {
      const snapshot = await this.repository.getSnapshot();
      requireAdmin(currentUser(snapshot, token));
      return { data: await searchCompetitorProducts(body) };
    }
    if (action === "profitDashboard") {
      const parsedDays =
        body.days !== undefined ? Number(body.days) : undefined;
      const result = await this.profitDashboard(token, parsedDays);
      return { data: result.data };
    }
    if (action === "cacheStats") {
      const snapshot = await this.repository.getSnapshot();
      requireAdmin(currentUser(snapshot, token));
      return {
        data: {
          version: snapshot.version,
          cache: this.responseCache.stats(),
          metaCapiConfigured: hasMetaCapiConfig(),
        },
      };
    }
    if (action === "cacheClear") {
      const snapshot = await this.repository.getSnapshot();
      requireAdmin(currentUser(snapshot, token));
      this.responseCache.invalidateAll();
      return { data: { ok: true, cleared: true } };
    }
    if (action === "quote") {
      const snapshot = await this.repository.getSnapshot();
      const result = quote(snapshot, body);
      if (body.trackCheckout === true) {
        const user = currentUser(snapshot, token);
        void sendMetaInitiateCheckoutEvent(result, {
          eventId:
            typeof body.eventId === "string" ? body.eventId : undefined,
          phone: typeof body.phone === "string" ? body.phone : user?.phone,
          userId: user?.id,
          ctx: metaCtx,
        });
      }
      return { data: result };
    }
    if (action === "trackCheckout") {
      const snapshot = await this.repository.getSnapshot();
      const user = currentUser(snapshot, token);
      const verified = quote(snapshot, body);
      const delivery = await sendMetaInitiateCheckoutEvent(verified, {
        eventId: typeof body.eventId === "string" ? body.eventId : undefined,
        phone: typeof body.phone === "string" ? body.phone : user?.phone,
        userId: user?.id,
        ctx: metaCtx,
      });
      return { data: { ok: true, quote: verified, capi: delivery } };
    }
    if (action === "track") {
      const snapshot = await this.repository.getSnapshot();
      return {
        data: track(snapshot.orders, body, currentUser(snapshot, token)),
      };
    }

    if (
      action === "importJobs" ||
      action === "importJob" ||
      action === "importPreview" ||
      action === "importCommit" ||
      action === "importRetry" ||
      action === "importSync" ||
      action === "importSeoAeo" ||
      action === "importDeleteJob"
    ) {
      const snapshot = await this.repository.getSnapshot();
      requireAdmin(currentUser(snapshot, token));
      switch (action) {
        case "importJobs":
          return { data: await this.imports.listJobs() };
        case "importJob":
          return { data: await this.imports.getJob(String(body.id || "")) };
        case "importDeleteJob":
          return { data: await this.imports.deleteJob(String(body.id || "")) };
        case "importPreview":
          return { data: await this.imports.createPreview(body) };
        case "importCommit": {
          const committed = await this.imports.commit(body);
          this.responseCache.invalidateAll();
          return { data: committed };
        }
        case "importRetry":
          return { data: await this.imports.retryFailed(body) };
        case "importSync": {
          const synced = await this.imports.syncImported(body);
          this.responseCache.invalidateAll();
          return { data: synced };
        }
        case "importSeoAeo": {
          const seo = await this.imports.prepareSeoAeo();
          this.responseCache.invalidateAll();
          return { data: seo };
        }
      }
    }

    const catalogChange =
      (action === "save" || action === "delete") &&
      (body.group === "products" || body.group === "settings");
    const result = await this.repository.update(async (store) => {
      const user = currentUser(store, token);
      const ok = { ok: true };
      switch (action) {
        case "register":
        case "login":
          return {
            data: ok,
            sessionCookie: await authenticate(store, token, action, body),
          };
        case "logout":
          logout(store, token);
          return { data: ok, sessionCookie: null };
        case "checkout":
          return { data: checkout(store, body, user) };
        case "status":
          return { data: changeStatus(store, body, user) };
        case "review":
          submitReview(store, body, user);
          break;
        case "support":
          submitTicket(store.tickets, body);
          break;
        case "signUpload":
          requireAdmin(user);
          return { data: signUpload(store, body.type) };
        case "save":
          requireAdmin(user);
          saveCatalogEntry(store, body);
          break;
        case "delete":
          requireAdmin(user);
          if (body.group === "orders") deleteOrder(store, body);
          else deleteCatalogEntry(store, body);
          break;
        case "toggle":
          requireAdmin(user);
          toggle(store, body);
          break;
        case "togglePlacement":
          requireAdmin(user);
          return { data: togglePlacement(store, body) };
        case "marginGuardCheck": {
          requireAdmin(user);
          const parsed = z
            .object({
              minMarginPercent: z.number().finite().min(0).max(95).optional(),
              autoReprice: z.boolean().optional(),
            })
            .parse(body);
          return { data: runMarginGuardSweep(store, parsed) };
        }
        default:
          throw new BadRequestException("Unknown action");
      }
      if (catalogChange) reconcileUploads(store);
      return { data: ok };
    });

    this.responseCache.invalidateAll();

    // Fire-and-forget WhatsApp & Meta CAPI Purchase alerts only after commit.
    if (action === "checkout" && result.data) {
      const order = result.data as Order;
      void notifyNewOrderWhatsApp(order);
      void sendMetaPurchaseEvent(order, metaCtx);
    }
    // Only delete after the product write commits. Run in the same writer queue
    // so a concurrent edit that reuses a photo can cancel a pending deletion.
    if (catalogChange && this.repository.snapshot.uploads?.some(due)) {
      const pending = await this.repository
        .update(cleanUploads)
        .catch(() => true);
      if (pending)
        return {
          data: {
            ok: true,
            warning:
              "Saved. Cloudinary cleanup will retry on the next catalog change.",
          },
        };
    }
    return result;
  }
}
