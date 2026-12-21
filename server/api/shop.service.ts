import { BadRequestException, Inject, Injectable } from "@nestjs/common";
import type { ActionBody } from "../common/validation";
import { StoreRepository } from "../database/store.repository";
import { requireAdmin, toggle } from "../features/admin/admin.service";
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
  changeStatus,
  checkout,
  quote,
  track,
} from "../features/orders/orders.service";
import { submitReview } from "../features/reviews/reviews.service";
import { submitTicket } from "../features/support/support.service";
import { shopView } from "./shop-view";

interface ActionResult {
  data: unknown;
  sessionCookie?: string | null;
}

@Injectable()
export class ShopService {
  constructor(
    @Inject(StoreRepository) private readonly repository: StoreRepository,
  ) {}

  async view(token: string) {
    const store = await this.repository.getSnapshot();
    return shopView(store, currentUser(store, token));
  }

  async execute(body: ActionBody, token: string): Promise<ActionResult> {
    const { action } = body;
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

    return this.repository.update(async (store) => {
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
        case "save":
          requireAdmin(user);
          saveCatalogEntry(store, body);
          break;
        case "delete":
          requireAdmin(user);
          deleteCatalogEntry(store, body);
          break;
        case "toggle":
          requireAdmin(user);
          toggle(store, body);
          break;
        default:
          throw new BadRequestException("Unknown action");
      }
      return { data: ok };
    });
  }
}
