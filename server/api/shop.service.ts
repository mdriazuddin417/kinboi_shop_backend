import { BadRequestException, Inject, Injectable } from "@nestjs/common";
import type { ActionBody } from "../common/validation";
import { StoreRepository } from "../database/store.repository";
import { requireAdmin, toggle, togglePlacement } from "../features/admin/admin.service";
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

@Injectable()
export class ShopService {
  constructor(
    @Inject(StoreRepository) private readonly repository: StoreRepository,
    @Inject(ImportService) private readonly imports: ImportService,
  ) {}

  async view(token: string) {
    const { store, cache } = await this.repository.getSnapshotWithCache();
    return {
      cache,
      data: shopView(store, currentUser(store, token)),
    };
  }

  async home(options: { limit?: number; section?: string } = {}) {
    const { store, cache } = await this.repository.getSnapshotWithCache();
    return {
      cache,
      data: homeView(store, options),
    };
  }

  async products() {
    const { store, cache } = await this.repository.getSnapshotWithCache();
    return {
      cache,
      data: {
        version: store.version,
        products: publicProducts(store),
      },
    };
  }

  async execute(body: ActionBody, token: string): Promise<ActionResult> {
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
    if (action === "quote") {
      const snapshot = await this.repository.getSnapshot();
      return { data: quote(snapshot, body) };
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
        case "importCommit":
          return { data: await this.imports.commit(body) };
        case "importRetry":
          return { data: await this.imports.retryFailed(body) };
        case "importSync":
          return { data: await this.imports.syncImported(body) };
        case "importSeoAeo":
          return { data: await this.imports.prepareSeoAeo() };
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
        default:
          throw new BadRequestException("Unknown action");
      }
      if (catalogChange) reconcileUploads(store);
      return { data: ok };
    });
    // Fire-and-forget WhatsApp alert only after the order has committed to storage.
    if (action === "checkout" && result.data) {
      void notifyNewOrderWhatsApp(result.data as Order);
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
