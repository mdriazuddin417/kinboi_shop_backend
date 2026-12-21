import { BadRequestException, ForbiddenException } from "@nestjs/common";
import { z } from "zod";
import type { ActionBody } from "../../common/validation";
import type { Store } from "../../database/store.types";
import type { User } from "../auth/auth.service";

const toggleGroup = z.enum(["users", "orders", "reviews", "tickets"]);

export function requireAdmin(user?: User) {
  if (!user?.admin) throw new ForbiddenException();
}

function selected<T extends { id: string }>(rows: T[], id: unknown): T {
  const row = rows.find((r) => r.id === id);
  if (!row) throw new BadRequestException("Invalid selection");
  return row;
}

export function toggle(store: Store, body: ActionBody) {
  const { id } = body;
  switch (toggleGroup.parse(body.group)) {
    case "users": {
      const user = selected(store.users, id);
      if (user.admin) throw new BadRequestException("Invalid selection");
      user.blocked = !user.blocked;
      store.sessions = store.sessions.filter((s) => s.user !== id);
      break;
    }
    case "orders": {
      const order = selected(store.orders, id);
      order.paid = !order.paid;
      break;
    }
    case "reviews": {
      const review = selected(store.reviews, id);
      review.approved = !review.approved;
      break;
    }
    case "tickets": {
      const ticket = selected(store.tickets, id);
      ticket.resolved = !ticket.resolved;
      break;
    }
  }
}
